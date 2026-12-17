import {ritualsApp,stages} from '../workspace/rituals/task';
import {CollectionDetail} from '../workspace/AnfReviewCollectionDetail';
import {reviewActionLabel} from '../workspace/ReviewTaskTrace';
import type {Recovery} from '../api/reviewCollections';
import {isActivity,tracksRecovery,type Stats,type Task} from './ReviewCollectionsData';

export const states={
  AWAITING_ORIGINAL:'等待原表',PREPARED:'准备完成',SCHEDULED:'已排期',BLOCKED:'排期受阻',
  QUEUED:'排队中',CLAIMED:'已领取',RUNNING:'执行中',WAITING_FOR_USER:'等待员工确认',
  AUTH_EXPIRED:'登录已过期',UPLOAD_PENDING:'等待上传',VALIDATING:'核验中',ARCHIVE_PENDING:'等待归档',
  COMPLETED:'执行完成',INCOMPLETE:'核验未完成',FAILED:'执行失败',CANCELLED:'已取消',UNKNOWN:'结果待核实',
};
const labels=new Map(Object.entries({
  ...states,PASS:'一致',FAIL:'发现差异',NOT_BOUND:'尚未绑定',BOUND:'已绑定',REVOKED:'绑定已撤销',CONFLICT:'绑定信息冲突',
  WAITING_FOR_CAPTURE:'等待采集',COMPLETE:'完整',NOT_REQUIRED:'无需采集',NOT_STARTED:'未开始',WAITING_LOGIN:'等待登录',
  VERIFIED:'已核验归档',PENDING:'等待归档',EXPIRED:'已过期',CANCEL_REQUESTED:'申请取消中',OUTCOME_UNKNOWN:'结果待核实',
  CLEANUP_PENDING:'等待清理',
}));
const label=(s?:string)=>labels.get(s??'')??'待核实';
const captureLabel=(state?:string)=>state==='PENDING'||state==='NOT_COLLECTED'?'等待采集':
  state==='INCOMPLETE'?'采集不完整':label(state);
const location=(task:Task)=>task.application_id===ritualsApp?
  task.shop_id?'小程序、微信小店':'渠道待核实':task.shop_id||'店铺待核实';
const progress=(task:Task)=>isActivity(task)&&task.execution_device==='browser'&&task.state==='INCOMPLETE'
  ?'执行结束，结论待核实':task.application_id===ritualsApp&&Object.hasOwn(stages,task.state)?stages[task.state]:label(task.state);
const conclusion=(task:Task)=>isActivity(task)?label(task.review_outcome):task.outcome==='INCOMPLETE'?'核验不完整':label(task.outcome);
const ms=(n:number|null)=>n===null?'—':n.toLocaleString('zh-CN')+' 毫秒';
const beijing=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium'});

export function Metrics({data}:{data:Stats}){
  const partial=data.source_state==='PARTIAL';
  return <>
    {partial&&<p role="status">统计仅覆盖创建日期可核实的任务，不能代表全部任务。</p>}
    <dl aria-label="复查统计" className="review-metrics">
      <div><dt>{partial?'已覆盖任务':'任务总量'}</dt><dd>{data.total}</dd></div>
      <div><dt>一致</dt><dd>{data.outcomes.PASS}</dd></div>
      <div><dt>发现差异</dt><dd>{data.outcomes.FAIL}</dd></div>
      {data.outcomes.INCOMPLETE!==undefined&&<div><dt>核验不完整</dt><dd>{data.outcomes.INCOMPLETE}</dd></div>}
      <div><dt>待核对</dt><dd>{data.outcomes.UNKNOWN}</dd></div>
    </dl>
    <p>异常任务 {data.exception_count} 笔 · 执行或采集异常 {data.technical_failure_count} 笔 · 复查有差异 {data.business_difference_count} 笔</p>
    {data.exception_count>0&&<p className="business-operations-note">已出结果但结论待核对也算异常，每笔只计一次。</p>}
    <details><summary>查看采集、结果和归档统计</summary>
      <p>采集完整 {data.collection_complete} 笔 · 未完整 {data.collection_incomplete} 笔 · 待核实 {data.collection_unknown} 笔</p>
      <p>已出结果 {data.result_count} 笔 · 归档已核验 {data.archive_verified} 笔 · 待归档 {data.archive_pending} 笔 · 归档待核实 {data.archive_unknown} 笔</p>
    </details>
  </>;
}

export const emptyFilters={shop:'',task:'',device:'',held:''};
const needsCheck=new Set(['FAILED','UNKNOWN','INCOMPLETE','OUTCOME_UNKNOWN','CANCEL_REQUESTED','CANCELLED','QUARANTINED','CLEANUP_PENDING']);
function recoveryLabel(item:Task){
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
function pageRecovery(rows:Task[]){
  const durations=rows.flatMap(item=>recoveryTime(item.recovery)??[]);
  const known=rows.filter(item=>item.recovery).length;
  const count=(name:string)=>known?rows.filter(item=>recoveryLabel(item)===name).length:'未知';
  return <>自动释放 {count('自动释放')}，人工解锁 {count('人工解锁')}，待核实 {count('待核实')}。
    {rows.some(item=>recoveryLabel(item)==='人工取消')&&<>人工取消 {count('人工取消')}。</>}
    {known<rows.length&&<>{rows.length-known} 条缺少占用记录，未计入统计。</>}
    {durations.length?<>从确认停止到解锁平均用时 {seconds(durations.reduce((sum,n)=>sum+n,0)/durations.length)}（仅含有记录的 {durations.length} 条）。</>:'暂无可核实的解锁耗时。'}</>;
}

export function TaskList({items,select,employee,selected,filters,filter}:{
  filters:typeof emptyFilters;filter:(next:typeof emptyFilters)=>void;
  items:Task[];select:(item?:Task)=>void;employee:(id:string)=>void;selected?:Task;
}){
  const hasRecovery=tracksRecovery(items[0]?.application_id);
  const rows=!hasRecovery?items:items.filter(item=>
    (item.shop_id??'').toLowerCase().includes(filters.shop.trim().toLowerCase()) &&
    item.task_id.toLowerCase().includes(filters.task.trim().toLowerCase()) &&
    (item.recovery?.device_suffix??'').toLowerCase().endsWith(filters.device.trim().toLowerCase()) &&
    (!filters.held||filters.held===(item.recovery?.store_held===true?'held':item.recovery?'free':'unknown')));
  return <>
    {hasRecovery&&<>
        <div className="review-page-filters" role="group" aria-label="仅筛选本页任务">
          <label>店铺编号<input value={filters.shop} onChange={e=>filter({...filters,shop:e.target.value})}/></label>
          <label>任务编号<input value={filters.task} onChange={e=>filter({...filters,task:e.target.value})}/></label>
          <label>电脑尾号<input value={filters.device} maxLength={6} onChange={e=>filter({...filters,device:e.target.value})}/></label>
          <label>占用状态<select value={filters.held} onChange={e=>filter({...filters,held:e.target.value})}>
            <option value="">全部</option><option value="held">占用中</option><option value="free">未占用</option><option value="unknown">未知</option>
          </select></label>
          <button type="button" className="dw-button" onClick={()=>filter(emptyFilters)}>清空本页筛选</button>
        </div>
        <p className="business-operations-note" role="status">筛选和恢复统计仅限当前页，显示 {rows.length} / {items.length} 条。
          {rows.length>0&&pageRecovery(rows)}</p>
    </>}
    {rows.length?<div className="station-table business-operations-table">
    <table aria-label="复查任务列表">
      <thead><tr><th>任务与员工</th><th>执行与采集</th><th>复查与归档</th>{hasRecovery&&<><th>电脑尾号</th><th>占用与恢复</th><th>停止确认至解锁</th></>}<th>操作</th></tr></thead>
      <tbody>{rows.map(item=>{
        const duration=recoveryTime(item.recovery);
        const activity=isActivity(item);
        const capture=activity&&item.collection.source_state!=='AVAILABLE'?
          item.collection.source_state==='NOT_CONNECTED'?'采集未接入':'采集暂不可用':captureLabel(item.collection?.state);
        return <tr key={item.task_id}>
          <th scope="row">{location(item)}<small>{item.task_id.slice(-8)}</small>
            <button type="button" className="review-owner" title="仅查看此员工" aria-label={'仅查看此员工 '+item.employee_id}
              onClick={()=>employee(item.employee_id)}>{(activity&&item.employee_name)||item.employee_id}</button></th>
          <td>{progress(item)}<small>{capture}</small>
            {activity&&item.collection.source_state==='AVAILABLE'&&item.collection.products.pages!==null&&<small>商品已读 {item.collection.products.pages} 页</small>}
            {!activity&&<small><span>计算 </span>{ms(item.timing.executionMs)}</small>}</td>
          <td>{conclusion(item)}
            {activity&&item.collection_source_mode==='SIT_SYNTHETIC_ACCEPTANCE'&&<small>合成联调</small>}
            <small>{item.file_archive?.state?label(item.file_archive.state):'归档待核实'}</small>
            {!activity&&<small>回传 {ms(item.timing.deliveryMs)}</small>}</td>
          {hasRecovery&&<><td>{item.recovery?.device_suffix||'—'}</td><td>{recoveryLabel(item)}</td>
            <td>{duration===undefined?'—':seconds(duration)}</td></>}
          <td><button type="button" className="dw-button" aria-expanded={selected?.task_id===item.task_id} aria-label={'查看任务 '+item.task_id.slice(-8)}
            onClick={()=>select(item)}>详情</button></td>
        </tr>;
      })}</tbody>
    </table>
    </div>:<p>当前页没有符合筛选条件的任务。</p>}
  </>;
}

export function Facts({row}:{row:Task}){
  const created=isActivity(row)?row.task_created_at:row.created_at;
  const time=<p>创建时间（北京时间） {created?beijing.format(new Date(created)):'待核实'}</p>;
  if(isActivity(row))return <>{time}<CollectionDetail task={row} admin/></>;
  return <>
    <h4>任务 {row.task_id}</h4>
    {time}
    {row.source_state==='UNKNOWN'&&<p>任务来源待核实，暂不能确认复查结论。</p>}
    <dl className="review-facts">
      <dt>员工</dt><dd>{row.employee_id}</dd><dt>{row.application_id===ritualsApp?'渠道':'店铺'}</dt><dd>{location(row)}</dd>
      <dt>任务状态</dt><dd>{progress(row)} · {label(row.binding_state)}</dd>
      <dt>复查结论</dt><dd>{conclusion(row)}</dd>
      <dt>采集情况</dt><dd>{captureLabel(row.collection?.state)} · 记录 {row.collection?.recordCount??'—'} 条 · 文件 {row.collection?.fileCount??'—'} 个</dd>
      <dt>结果归档</dt><dd>{label(row.file_archive?.state)}</dd>
      <dt>计算耗时</dt><dd>{ms(row.timing.executionMs)}</dd>
      <dt>回传耗时</dt><dd>{ms(row.timing.deliveryMs)}</dd>
    </dl>
    {row.operation==='coupon' && (row.collection?.coupon_shop_scope==='UNKNOWN'||row.collection?.coupon_brand_scope==='UNKNOWN')&&
      <p>优惠券的实际适用范围待核实，请勿据此认定只适用于当前店铺或品牌。</p>}
    <details><summary>关联回执与审计</summary>
      <p>仅显示可核实关联的在线记录，不代表完整历史。</p>
      <h5>上传回执</h5>
      {row.trace?.operation_receipts.source_state==='AVAILABLE'?<>
        <ul>{row.trace.operation_receipts.items.map(r=><li key={r.operation_id}>
          {beijing.format(new Date(r.created_at))} · {{COMMITTED:'已生效',PENDING:'处理中',NOT_APPLIED:'未生效',UNKNOWN:'待核实'}[r.state]} · {r.operation_id}
        </li>)}</ul>
        {row.trace.operation_receipts.truncated&&<p>仅显示最近 20 条上传回执。</p>}
      </>:<p>{row.trace?.operation_receipts.source_state==='UNAVAILABLE'?'上传回执暂不可用。':'尚无可核实的关联上传回执。'}</p>}
      <h5>安全审计</h5>
      {row.trace?.audit_events.source_state==='AVAILABLE'?<>
        <ul>{row.trace.audit_events.items.map(e=><li key={e.event_id}>
          {beijing.format(new Date(e.occurred_at))} · {reviewActionLabel(e.action)} · {{success:'记录成功',failed:'失败',partial:'部分完成',cancelled:'已取消'}[e.outcome]} · {e.event_id}
        </li>)}</ul>
        {row.trace.audit_events.truncated&&<p>仅显示最近 20 条审计记录。</p>}
      </>:<p>{row.trace?.audit_events.source_state==='UNAVAILABLE'?'关联审计暂不可用。':'尚无可核实的关联审计。'}</p>}
    </details>
  </>;
}
