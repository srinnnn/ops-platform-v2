import ReviewRecovery from './ReviewRecovery';
import {startNotice} from './reviewStartStatus';
import {useBrowserRegistration} from './useBrowserRegistration';
import React from 'react';
import type {ReviewCollection} from '../api/reviewCollections';
import ReviewResultDetail from './ReviewResultDetail';
import ReviewCollectionFiles from './ReviewCollectionFiles';
import ReviewInputDetail from './ReviewInputDetail';
import ReviewTaskTrace from './ReviewTaskTrace';
import TaskNotificationHistory from './TaskNotificationHistory';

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

export function CollectionDetail({task,actorId,admin=false,registration}: {task: ReviewCollection;actorId?:string;admin?:boolean;registration?:'checking'|'registered'}) {
  const status=useBrowserRegistration(task,admin?undefined:actorId,registration);
  const facts = task.collection;
  const notice=startNotice(task,status);
  const synthetic = task.collection_source_mode === 'SIT_SYNTHETIC_ACCEPTANCE';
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
    {task.execution_device!=='browser' && (admin||actorId===task.employee_id)&&<ReviewRecovery task={task}/>}
    <ReviewInputDetail task={task}/>
    {admin&&<ReviewTaskTrace trace={task.trace}/>}
    <ReviewResultDetail result={task.review_result}/>
    {actorId&&<ReviewCollectionFiles task={task} actorId={actorId}/>}
    {!admin && actorId===task.employee_id && task.execution_id &&
      <TaskNotificationHistory actor={actorId} execution={task.execution_id}/>}
  </section>;
}
