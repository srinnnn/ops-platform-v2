import {useEffect, useState} from 'react';
import {platformTasksChanged} from '../../api/platformTasks';
import type {WorkbenchLaunchContext} from '../../workspace/appRegistry';
import {RapidoReviewError, unknownResult, type ReviewApi} from './api';
import {isRapidoScope, operationNames} from './constants';
import {
  collectPrepared, createOnce, fingerprintOf, isActiveRapidoTask, promotionFingerprint, recover, useRapidoWork, type StartReview,
} from './recovery';
import RapidoExcelPanels from './RapidoExcelPanels';
import RapidoCouponPanel from './RapidoCouponPanel';
import RapidoPromotionPanel from './RapidoPromotionPanel';
import RapidoResultView, {taskLabel} from './RapidoResultView';
import type {Task} from './types';

const tabs = ['listing_before', 'listing_after', 'price', 'coupon', 'promotion_review'] as const;
type Tab = typeof tabs[number];

function Launch({employee, application, plannedTime, sensitive}: WorkbenchLaunchContext) {
  const {run, busy, error} = useRapidoWork(employee);
  const [tab, setTab] = useState<Tab>('listing_before');
  const [history, setHistory] = useState<Task[]>([]);
  const [selected, setSelected] = useState<Task>();
  const [historical, setHistorical] = useState<Task>();
  const [verified, setVerified] = useState(false);
  const blocked = !!plannedTime || sensitive;
  const active = selected && isActiveRapidoTask(selected);

  function onTask(task: Task) {
    setSelected(task);
    setHistory(rows => [task, ...rows.filter(item => item.task_id !== task.task_id)]);
    window.dispatchEvent(new Event(platformTasksChanged));
  }

  async function check(api: ReviewApi) {
    const data = await recover(api, employee).catch(reason => {
      if (!api.signal.aborted) setVerified(false);
      throw reason;
    });
    api.signal.throwIfAborted();
    setHistory(data.history);
    setSelected(data.selected);
    setVerified(true);
    return data;
  }
  function load() {
    run('正在核对在途原单…', async api => { await check(api); });
  }
  useEffect(load, [run, employee]);

  const start: StartReview = request => {
    run('正在核对原单、插件授权和商家登录状态…', async api => {
      const data = await check(api);
      if (data.selected) return;
      const coupon = 'couponIds' in request;
      const operation = coupon ? 'coupon' : 'promotion_review';
      const fingerprint = await (coupon ? fingerprintOf(request.couponIds) : promotionFingerprint(request.scope));
      let task: Task;
      try {
        task = await createOnce(api, employee, operation, fingerprint, async key => {
          const row = coupon ? await api.createCoupon(request.couponIds, key) : await api.preparePromotion(request.scope, key);
          if (row.operation !== operation || (coupon ? JSON.stringify(row.coupon_ids) !== JSON.stringify(request.couponIds)
            : !row.scope || await promotionFingerprint(row.scope) !== fingerprint)) throw new RapidoReviewError(unknownResult);
          return row;
        });
      } catch (reason) {
        api.signal.throwIfAborted();
        const latest = await check(api);
        if (latest.selected) return;
        throw reason;
      }
      onTask(task);
      if (task.state === 'PREPARED') await collectPrepared(api, task, onTask);
    }, true);
  };

  const result = selected && <RapidoResultView key={selected.task_id} task={selected} run={run}
    onTask={onTask} editable={verified && !blocked}/>;
  return <section className="rapido-review" aria-label="RAPIDO 复查工作台">
    <h3>RAPIDO · 商品与营销复查</h3>
    {blocked && <p role="alert">本应用需立即执行，请取消计划时间和敏感操作选项后再继续。</p>}
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert">{error} <button type="button" className="dw-button" onClick={load}>重新核对原单</button></p>}
    <fieldset className="rr-fields" disabled={!!busy}>
      {active && <section aria-label="继续原单">
        <p className="rr-warning">发现未完成的原单，请继续处理，勿重复建单。</p>
        {result}
      </section>}
      {verified && !active && <>
        <div className="rr-tabs" role="group" aria-label="复查类型">{tabs.map(item =>
          <button type="button" key={item} className="dw-button" aria-pressed={tab === item}
            onClick={() => { setTab(item); setSelected(undefined); }}>
            {operationNames[item]}
          </button>)}</div>
        <fieldset className="rr-fields" disabled={blocked}>
          {tab === 'coupon' ? <RapidoCouponPanel start={start}/> :
            tab === 'promotion_review' ? <RapidoPromotionPanel employee={employee} start={start} run={run}/> :
            <RapidoExcelPanels operation={tab} canUpload={application.actions.includes('file.upload')} run={run} onTask={onTask}/>}
        </fieldset>
        {result}
      </>}
      {!!history.length && <details>
        <summary>任务历史（{history.length}）</summary>
        <ul className="rr-history rr-scroll">{history.map(task =>
          <li key={task.task_id}><button className="dw-button" type="button"
            aria-pressed={task.task_id === (active ? historical ?? selected : selected)?.task_id}
            onClick={() => run('正在读取原单…', async api => {
              const item = await api.getTask(task.task_id);
              if (active && !isActiveRapidoTask(item) && item.task_id !== selected?.task_id) setHistorical(item);
              else { setSelected(item); setHistorical(undefined); }
            })}>
            {taskLabel(task)} · {task.created_at && new Date(task.created_at).toLocaleString('zh-CN')} · {task.task_id}
          </button></li>)}</ul>
        {active && historical && <RapidoResultView key={historical.task_id} task={historical}
          run={run} onTask={setHistorical} editable={false}/>}
      </details>}
    </fieldset>
  </section>;
}

export default function RapidoLaunchPanel(props: WorkbenchLaunchContext) {
  const {application, employee, brandId} = props;
  if (!employee || !isRapidoScope(brandId, application.application_id) || !application.active ||
      !application.actions.includes('view') || !application.actions.includes('execute')) {
    return <p role="alert">当前账号无权创建复核任务。</p>;
  }
  return <Launch key={employee} {...props}/>;
}
