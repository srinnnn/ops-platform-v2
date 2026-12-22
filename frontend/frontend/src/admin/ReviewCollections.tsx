import {emptyFilters,filterRecovery,RecoveryFilters,recoveryLabel,recoveryTime,seconds} from './ReviewRecoveryFilters';
import {platformTasksChanged} from '../api/platformTasks';
import {isRituals} from '../workspace/rituals/task';
import React, {useEffect, useRef, useState} from 'react';
import {ApiError} from '../api/core';
import {readReviewCollection, readReviewCollections, type ReviewCollection, type ReviewCollectionScope} from '../api/reviewCollections';
import ReviewResultDetail from '../workspace/ReviewResultDetail';
import ReviewCollectionFiles from '../workspace/ReviewCollectionFiles';
import type {DateBasis} from '../api/managementCoverage';
import ReviewRecovery from '../workspace/ReviewRecovery';
import {startNotice} from '../workspace/reviewStartStatus';
import ReviewInputDetail from '../workspace/ReviewInputDetail';
import ReviewTaskTrace from '../workspace/ReviewTaskTrace';
import ThreeBrandReviewCollections from './ThreeBrandReviewCollections';
import {registeredReviewTool} from '../workspace/reviewEnrollment';

const states: Record<string, string> = {AWAITING_ORIGINAL:'等待原表', PREPARED:'准备完成', SCHEDULED:'已排期', BLOCKED:'排期已阻止', QUEUED:'待执行', CLAIMED:'已领取',
  RUNNING:'执行中', WAITING_FOR_USER:'等待员工确认', AUTH_EXPIRED:'登录已过期', UPLOAD_PENDING:'待上传', VALIDATING:'核验中',
  ARCHIVE_PENDING:'等待归档', COMPLETED:'执行完成', INCOMPLETE:'采集不完整', FAILED:'执行失败', UNKNOWN:'待核实', CANCELLED:'已取消'};
const phases = {WORKBOOK:'读取原表', PRODUCTS:'采集商品', ACTIVITIES:'采集活动', ARCHIVE:'整理结果'};
const collectionStates = {NOT_STARTED:'尚未开始', RUNNING:'采集中', WAITING_LOGIN:'等待登录', COMPLETED:'采集完成',
  INCOMPLETE:'采集不完整', FAILED:'采集失败', UNKNOWN:'待核实'};
const errors: Record<string, string> = {INVALID_INPUT:'原表或复查范围无效', INCOMPLETE_SOURCE:'来源数据尚不完整',
  WAITING_FOR_OPERATOR:'需要员工完成商家登录', BROWSER_READ_FAILED:'业务页面读取失败', INTERNAL_ERROR:'采集过程尚未核实',
  EVIDENCE_WRITE_FAILED:'采集证据未能完整保存', RECORD_WRITE_FAILED:'采集记录未能完整保存', LOG_WRITE_FAILED:'运行记录未能完整保存'};
const count = (value: number | null) => value === null ? '未知' : value.toLocaleString('zh-CN');
const complete = (value: boolean | null) => value === null ? '待核实' : value ? '完整' : '未完整';
const date = (value: string) => new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', dateStyle:'short', timeStyle:'medium'}).format(new Date(value));
const problem = (error: unknown) => error instanceof ApiError && [401,403].includes(error.status)
  ? '当前无权查看复查采集记录。' : '采集记录暂时无法读取，请刷新重试。';

export function CollectionDetail({task,actorId,admin=false,executionNotice}: {task: ReviewCollection;actorId?:string;admin?:boolean;executionNotice?:string}) {
  const synthetic = task.collection_source_mode === 'SIT_SYNTHETIC_ACCEPTANCE';
  const notice = executionNotice ?? (task.execution_device !== 'browser' ? startNotice(task) : undefined);
  const facts = task.collection;
  const elapsed=facts.source_state==='AVAILABLE'&&facts.started_at
    ?Date.parse(facts.finished_at??facts.updated_at)-Date.parse(facts.started_at):NaN;
  return <section className="review-collection-detail" aria-label="复查采集详情">
    <h4>任务 {task.task_id}</h4>
    <dl><dt>品牌</dt><dd>{task.brand_id==='e4df136a99874a164cf5910e8f8921c9'?'AF':'HCO'}</dd>
      <dt>应用</dt><dd>AF / HCO 活动复查</dd><dt>员工</dt><dd>{task.employee_name?`${task.employee_name} · ${task.employee_id}`:task.employee_id}</dd>
      <dt>店铺</dt><dd>{task.shop_id??'尚未核实'}</dd><dt>执行编号</dt><dd>{task.execution_id??'尚未取得执行记录'}</dd></dl>
    <dl><dt>执行状态</dt><dd>{notice?<span role="status">{notice}</span>:states[task.state] ?? '待核实'}</dd>
      <dt>复查结论</dt><dd>{task.review_outcome === 'PASS' ? '通过' : task.review_outcome === 'FAIL' ? '存在差异或冲突' : '待核实'}</dd>
      <dt>结果归档</dt><dd>{task.file_archive?.state === 'VERIFIED' ? '已核验归档' : '尚未核验完成'}</dd></dl>
    {task.schedule_id&&task.scheduled_for&&<dl><dt>计划执行时间</dt><dd>{date(task.scheduled_for)}</dd></dl>}
    {synthetic && <dl><dt>核准采集来源</dt><dd>SIT合成联调</dd></dl>}
    {facts.source_state !== 'AVAILABLE' ? <p role="status">{facts.source_state === 'NOT_CONNECTED'
      ? '此任务尚未接入采集进度，数量与完整性未知。' : '采集进度暂不可用，数量与完整性未知。'}</p> : <>
      <dl><dt>当前采集</dt><dd>{phases[facts.phase]} · {collectionStates[facts.state]}</dd>
        <dt>开始时间</dt><dd>{facts.started_at?date(facts.started_at):'未知'}</dd>
        <dt>结束时间</dt><dd>{facts.finished_at?date(facts.finished_at):'未知'}</dd>
        <dt>更新时间</dt><dd>{date(facts.updated_at)}</dd>
        <dt>{facts.finished_at?'采集用时':'截至最近回传用时'}</dt><dd>{Number.isFinite(elapsed)&&elapsed>=0?`${(elapsed/1000).toLocaleString('zh-CN',{maximumFractionDigits:3})} 秒`:'未知'}</dd>
        {!synthetic && <><dt>数据来源</dt><dd>{facts.source === 'DATA_QUERY' ? '业务系统查询' : '业务页面读取'}</dd></>}</dl>
      <div className="station-table"><table aria-label="实际采集进度"><thead><tr><th>采集项</th><th>已读取</th><th>来源总量</th><th>完整性</th></tr></thead>
        <tbody><tr><th scope="row">商品记录（条）</th><td>{count(facts.products.records)}</td><td>{count(facts.products.total)}</td><td>{complete(facts.products.complete)}</td></tr>
          <tr><th scope="row">活动清单（个）</th><td>{count(facts.activities.records)}</td><td>{count(facts.activities.total)}</td><td>{complete(facts.activities.complete)}</td></tr>
          <tr><th scope="row">活动详情（有效候选）</th><td>{count(facts.activities.details_read)}</td><td>{count(facts.activities.details_total)}</td><td>—</td></tr>
          <tr><th scope="row">详情读取失败（个）</th><td>{count(facts.activities.details_failed??null)}</td><td>—</td><td>—</td></tr></tbody></table></div>
      <p className="business-operations-note">商品已读 {count(facts.products.pages)} 页。活动详情总量仅包含需要复查的活动。</p>
      {facts.error_code && <p role="status">采集中断原因：{errors[facts.error_code] ?? '原因待核实'}</p>}
    </>}
    {(admin||actorId===task.employee_id)&&<ReviewRecovery task={task} storeHeld={admin && task.recovery?.store_held}/>}
    <ReviewInputDetail task={task}/>
    {admin&&<ReviewTaskTrace trace={task.trace}/>}
    <ReviewResultDetail result={task.review_result}/>
    {actorId&&<ReviewCollectionFiles task={task} actorId={actorId}/>}
  </section>;
}

function ScopedCollections({scope,from,to,dateBasis,employeeFilter}: {scope: ReviewCollectionScope; dateBasis:DateBasis; from: string; to: string;employeeFilter?:React.ReactNode}) {
  const [state,setState] = useState('');
  const [refresh,setRefresh] = useState(0);
  const [result,setResult] = useState<{items: ReviewCollection[]; cursor: string | null}>();
  const [error,setError] = useState('');
  const [loading,setLoading] = useState(false);
  const [selected,setSelected] = useState('');
  const [detail,setDetail] = useState<ReviewCollection>();
  const [detailError,setDetailError] = useState('');
  const [more,setMore] = useState(false);
  const moreRequest = useRef<AbortController | null>(null);
  const scopeKey = JSON.stringify(scope);
  const [filters,setFilters]=useState(emptyFilters);
  const items=result?.items??[];
  const rows=filterRecovery(items,filters);
  const selectedRow=rows.find(row=>row.task_id===selected);
  const held=selectedRow?.execution_id===detail?.execution_id ? selectedRow?.recovery : undefined;
  function filter(next:typeof emptyFilters){
    setSelected('');setDetail(undefined);setFilters(next);
  }
  useEffect(()=>{
    function changed(){moreRequest.current?.abort();moreRequest.current=null;setRefresh(n=>n+1);}
    window.addEventListener(platformTasksChanged,changed);
    return ()=>window.removeEventListener(platformTasksChanged,changed);
  },[]);
  useEffect(() => {
    const controller = new AbortController();
    setResult(undefined); setError(''); setSelected(''); setDetail(undefined); setLoading(true); setMore(false);
    readReviewCollections(scope, {from,to,date_basis:dateBasis,...(state ? {state} : {})}, controller.signal).then(page => {
      if (!controller.signal.aborted) setResult({items:page.items,cursor:page.next_cursor});
    }).catch(cause => { if (!controller.signal.aborted) setError(problem(cause)); })
      .finally(() => {if (!controller.signal.aborted) setLoading(false);});
    return () => controller.abort();
  }, [scopeKey,from,to,state,refresh,dateBasis]);
  useEffect(() => {
    setDetail(undefined); setDetailError('');
    if (!selected) return;
    const controller = new AbortController();
    readReviewCollection(scope, selected, controller.signal,dateBasis).then(value => {
      if (!controller.signal.aborted) setDetail(value);
    }).catch(cause => {if (!controller.signal.aborted) setDetailError(problem(cause));});
    return () => controller.abort();
  }, [scopeKey,selected,refresh,dateBasis]);
  // A changed brand/date/filter remounts this component; never append a response
  // from a previous permission context or reuse a consumed pagination cursor.
  useEffect(() => () => moreRequest.current?.abort(), []);
  async function loadMore() {
    if (moreRequest.current || !result?.cursor) return;
    const cursor = result.cursor;
    const controller = new AbortController();
    moreRequest.current = controller;
    setMore(true); setError('');
    try {
      const next = await readReviewCollections(scope, {from,to,date_basis:dateBasis,...(state ? {state} : {}),cursor}, controller.signal);
      if (controller.signal.aborted) return;
      const ids = new Set(result.items.map(item => item.task_id));
      if (next.items.some(item => ids.has(item.task_id))) throw new Error('Duplicate collection page');
      setResult(previous => {
        if (!previous || previous.cursor !== cursor) return previous;
        return {items:[...previous.items,...next.items],cursor:next.next_cursor};
      });
    } catch (cause) {if (!controller.signal.aborted) {setError(problem(cause)); setResult(previous => previous && {...previous,cursor:null});}}
    finally {if (!controller.signal.aborted) {moreRequest.current = null; setMore(false);}}
  }
  return <section aria-labelledby="review-collection-heading">
    <header className="business-operations-heading"><h3 id="review-collection-heading">AF / HCO 复查采集</h3>
      <button type="button" className="dw-button" disabled={loading || more} onClick={()=>setRefresh(value=>value+1)}>刷新采集</button></header>
    <p className="business-operations-note">按上海时间 {from} 至 {to} 的{dateBasis==='task_created'?'任务创建日':'业务完成日'}筛选。</p>
    {employeeFilter}
    <label className="station-controls">任务状态 <select aria-label="复查采集任务状态" value={state} disabled={more} onChange={event=>setState(event.target.value)}>
      <option value="">全部状态</option>{Object.entries(states).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
    {loading && <p role="status">正在读取采集记录…</p>}
    {error && <p role="alert">{error}</p>}
    {result && !result.items.length && <p role="status">当前范围没有可核实的采集记录。</p>}
    {items.length>0&&<RecoveryFilters items={items} rows={rows} filters={filters} filter={filter} loaded/>}
    {items.length>0&&!rows.length&&<p>已加载的任务中没有符合筛选条件的记录。</p>}
    {rows.length>0 && <div className="station-table"><table aria-label="复查采集记录"><thead><tr><th>任务</th><th>员工</th><th>状态</th><th>店铺</th><th>电脑尾号</th><th>占用与恢复</th><th>停止确认至解锁</th><th>操作</th></tr></thead>
      <tbody>{rows.map(task=><tr key={task.task_id}><th scope="row">{task.task_id}</th><td>{task.employee_id}</td><td>{states[task.state] ?? '待核实'}</td>
        <td>{task.shop_id||'待确认'}</td><td>{task.recovery?.device_suffix||'—'}</td><td>{recoveryLabel(task)}</td>
        <td>{recoveryTime(task.recovery)===undefined?'—':seconds(recoveryTime(task.recovery)!)}</td>
        <td><button type="button" className="dw-button" aria-pressed={selected===task.task_id} onClick={()=>setSelected(task.task_id)}>查看采集</button></td></tr>)}</tbody></table></div>}
    {result?.cursor && <button type="button" className="dw-button" disabled={more} onClick={()=>void loadMore()}>{more?'正在读取…':'加载更多采集'}</button>}
    {selected && !detail && !detailError && <p role="status">正在核对任务采集详情…</p>}
    {detailError && <p role="alert">{detailError}</p>}
    {selectedRow && detail && <CollectionDetail task={{...detail,recovery:held}} actorId={scope.actorId} admin={scope.view==='admin'}/>}
  </section>;
}

export default function ReviewCollections({actorId,brandId,application,from,to,dateBasis='task_created'}: {actorId: string; dateBasis?:DateBasis; brandId: string; application?: string; from: string; to: string}) {
  const [employeeDraft,setEmployeeDraft]=useState(''),[employeeId,setEmployeeId]=useState(''),[filterError,setFilterError]=useState('');
  if(registeredReviewTool(brandId,application)||isRituals(brandId,application??''))return <ThreeBrandReviewCollections key={JSON.stringify([actorId,brandId,application,from,to])} scope={{brand:brandId,application,from,to}}/>;
  if (!['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'].includes(brandId) ||
      application && application !== 'p4-anf-hco-review') return <p>选择 AF 或 HCO 的复查应用后可查看采集详情。</p>;
  const employeeFilter=<form className="station-controls" aria-label="采集员工筛选" onSubmit={event=>{
    event.preventDefault();const value=employeeDraft.trim();
    if(value&&!/^[A-Za-z0-9_-]{1,128}$/.test(value)){setFilterError('请输入有效的员工编号。');return;}
    setFilterError('');setEmployeeId(value);
  }}><label>员工编号<input value={employeeDraft} maxLength={128} placeholder="留空查看全部员工" onChange={event=>setEmployeeDraft(event.target.value)}/></label>
    <button type="submit" className="dw-button">筛选员工</button>{filterError&&<p role="alert">{filterError}</p>}</form>;
  return <ScopedCollections key={JSON.stringify([actorId,brandId,from,to,employeeId,dateBasis])} dateBasis={dateBasis} scope={{actorId,brandId,view:'admin',...(employeeId?{employeeId}:{})}} from={from} to={to} employeeFilter={employeeFilter}/>;
}
