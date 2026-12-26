import {useEffect, useRef, useState} from 'react';
import {bioreApi, expired, ReviewError, type FileKind} from './api';
import {categories, type Category, type Result, type Task} from './types';

const states: Record<string, string> = {
  PREPARED: '待开始采集', COLLECTING: '采集中', COMPLETED: '复查完成', CANCELLED: '已取消', FAILED: '采集失败',
};
const statuses: Record<string, string> = {
  PASS: '符合', FAIL: '有差异', UNKNOWN: '待确认', NOT_APPLICABLE: '不适用',
};
const failures: Record<string, string> = {
  WRONG_SHOP: '店铺不符，请核对千牛和 OMS 的店铺。',
  LOGIN_REQUIRED: '登录已失效，请重新登录对应后台。',
  CAPTURE_INCOMPLETE: '采集不完整，请核对商品范围和后台数据。',
};
export const stateLabel = (row: Task) => states[row.state] ?? '状态待核实';

function Finding({item}: {item: Result}) {
  const rule = typeof item.actual === 'object' && !Array.isArray(item.actual) ? item.actual : null;
  const actual = Array.isArray(item.actual) ? item.actual.join('、') || '无' :
    typeof item.actual === 'object' ? rule?.threshold : item.actual;
  return <div>
    <strong data-color={item.color ?? item.status}>{statuses[item.status] ?? '待核实'}</strong> · {item.reason}
    {item.item_id && <p>商品 {item.item_id}{item.sku_id && ' · SKU ' + item.sku_id}</p>}
    {item.standard && <p>加赠规则 {item.standard.raw}（{item.standard.cell}）</p>}
    {item.activity_code && <p>活动编号 {item.activity_code}</p>}
    {item.expected != null && <p>标准 {item.expected} · 实际 {actual ?? '未取得'}</p>}
    {!!rule?.gifts?.length && <p>候选赠品 {rule.gifts.map(g => g.name).join('、')}</p>}
    <details><summary>技术详情</summary><pre>{JSON.stringify(item, null, 2)}</pre></details>
  </div>;
}

export default function BioreResultView({row, canExecute}: {row: Task; canExecute: boolean}) {
  const [task, setTask] = useState(row);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => { running.current?.abort(); running.current = null; }, []);
  const pruned = task.retention_state === 'DETAIL_PRUNED';
  const issues = pruned ? [] : (task.results ?? []).filter(r => r.status === 'FAIL' || r.status === 'UNKNOWN');
  const acknowledged = new Map((task.acknowledgements ?? []).flatMap(event =>
    event.result_ids.map(id => [id, event] as const)));
  const pending = issues.filter(r => !acknowledged.has(r.result_id));
  const complete = task.state === 'COMPLETED';

  async function perform(action: FileKind | 'ack', resultId?: string) {
    if (running.current || pruned) return;
    if (action === 'ack' && (!canExecute || !complete || !pending.length ||
        (resultId ? !pending.some(r => r.result_id === resultId) : !checking))) return;
    const controller = new AbortController();
    const {signal} = controller;
    running.current = controller;
    setBusy(action === 'ack' ? '正在登记悉知…' : '正在核对文件并下载…');
    setError('');
    setChecking(false);
    try {
      const api = bioreApi(task.employee_id, signal);
      if (action === 'ack') {
        const updated = await api.acknowledge(task.task_id, resultId);
        if (!signal.aborted) setTask(updated);
      } else await api.download(task, action);
    } catch (reason) {
      if (!signal.aborted) setError(reason instanceof ReviewError ? reason.message :
        action === 'ack' ? '悉知结果待核对，请重新打开原单查看记录。' : '下载中断，请确认网络和文件权限后重试。');
    } finally {
      if (!signal.aborted) { running.current = null; setBusy(''); }
    }
  }

  return <section className="biore-review biore-card" aria-label="碧柔复查结果">
    <h4>{stateLabel(task)} · {task.task_id}</h4>
    {task.failure_reason && <p>{failures[task.failure_reason] ?? '请联系管理员核实失败原因。'}</p>}
    {pruned && <p>{expired} 已悉知 {task.acknowledged_count ?? 0} 项。</p>}
    {complete && !pruned && <div>
      <h4>业务告知清单 · {pending.length} 项待悉知</h4>
      <p>悉知只记录操作人和时间，原始复查结论保持不变。</p>
      {!!pending.length && canExecute && (checking ?
        <div className="biore-actions">
          <strong>确认已逐项阅读剩余 {pending.length} 条告知？</strong>
          <button type="button" className="dw-button" onClick={() => void perform('ack')}>确认全部悉知</button>
          <button type="button" className="dw-button" onClick={() => setChecking(false)}>返回核对</button>
        </div> :
        <button type="button" className="dw-button" disabled={!!busy} onClick={() => setChecking(true)}>一键悉知</button>)}
    </div>}
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert">{error}</p>}
    {complete && (Object.keys(categories) as Category[]).map(category => {
      const counts = task.summary?.[category];
      const rows = issues.filter(item => item.category === category);
      return <section key={category} className="biore-section">
        <h5>{categories[category]}</h5>
        <p>{counts ? Object.entries(counts).map(([status, count]) => (statuses[status] ?? '待核实') + ' ' + count).join(' · ') || '无适用项' : '暂无摘要'}</p>
        {rows.map(item => {
          const event = acknowledged.get(item.result_id);
          return <div className="biore-finding" key={item.result_id}>
            <Finding item={item}/>
            {event ? <span>已悉知 · {event.employee_id} · {new Date(event.acknowledged_at).toLocaleString('zh-CN')}</span> :
              canExecute && <button className="dw-button" type="button" disabled={!!busy || checking}
                onClick={() => void perform('ack', item.result_id)}>悉知</button>}
          </div>;
        })}
      </section>;
    })}
    {!pruned && <div className="biore-actions">
      {(task.original_ready || task.original_file) && <button className="dw-button" type="button" disabled={!!busy}
        onClick={() => void perform('original')}>下载机制原表</button>}
      {complete && <button className="dw-button" type="button" disabled={!!busy}
        onClick={() => void perform('audit-bundle')}>下载整合审计包 ZIP</button>}
    </div>}
  </section>;
}
