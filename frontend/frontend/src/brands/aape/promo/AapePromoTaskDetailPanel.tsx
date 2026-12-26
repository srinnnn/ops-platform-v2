import {useEffect, useRef, useState} from 'react';
import type {WorkbenchDetailContext} from '../../../workspace/appRegistry';
import {expired, promoApi, PromoError, type Preview, type Task} from './api';

const states = {ADDED: '新增', UNCHANGED: '不变', REMOVED: '移出', CHANGED: '变更'};

function Table({title, columns, rows}: {title: string; columns: string[]; rows: (string | number | undefined)[][]}) {
  return <section>
    <h4>{title}（{rows.length}）</h4>
    <div className="aape-scroll" tabIndex={0}>
      <table aria-label={title}>
        <thead><tr>{columns.map(label => <th key={label}>{label}</th>)}</tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell || (cell === 0 ? 0 : '—')}</td>)}</tr>)}</tbody>
      </table>
    </div>
  </section>;
}

export function Comparison({plan}: {plan: Preview}) {
  const {rows, tiers, removed = [], navigation} = plan;
  return <div>
    <h4>{plan.name} · {plan.kind}</h4>
    <p>{plan.store_name}（店铺 {plan.shop_id}） · 参活 {rows.length} 款 · 资料核对时间 {plan.rules.资料核对时间}</p>
    {tiers ? <>
      <p>{plan.rules.活动操作} · {plan.rules.发放方式} · {plan.rules.商品范围} {plan.rules.使用渠道}</p>
      <p>发行 {plan.rules.发行量} 张，每人限领 {plan.rules.每人限领} 张</p>
      <p>领取 {plan.rules.领取开始} 至 {plan.rules.领取截止}<br/>付款 {plan.rules.付款开始} 至 {plan.rules.付款截止}</p>
      {plan.rules.原活动编号 && <p>原活动 {plan.rules.原活动编号} · 清单版本 {plan.rules.原清单版本}</p>}
      <Table title="券规则" columns={[String(plan.rules.门槛单位) + '门槛', String(plan.rules.优惠方式)]}
        rows={tiers.map(t => [t.门槛, t.优惠值])}/>
      <p>新增 {rows.filter(r => r.state === 'ADDED').length} 款，移出 {removed.length} 款。导入表包含全部参活款。</p>
      <Table title="参活差异" columns={['来源', '原表行', '商品编码', '变化']}
        rows={[...rows, ...removed].map(r => [r.state === 'REMOVED' ? '原清单' : '参活商品', r.source_row, r.plu, states[r.state]])}/>
    </> : <>
      {navigation && <>
        <Table title="专区标签" columns={['原表行', '商品编码', '分区', '小类', '原标签', '合并后标签']}
          rows={rows.map(r => [r.source_row, r.plu, r.zone, r.subcategory, r.before_banners?.join('、'), r.after_banners?.join('、')])}/>
        <Table title="专区导航" columns={['分区', '标签', '原标题', '新标题', '原图片', '微信图片', '原显示', '是否显示', '原链接', '目标链接']}
          rows={navigation.map(n => [n.zone, n.banner, n.before?.title, n.after.title, n.before?.image, n.after.image,
            n.before?.visible, n.after.visible, n.before?.link, n.after.link])}/>
      </>}
      <Table title="调价直降" columns={['原表行', '商品编码', '原售价', '目标售价', '差额（元）']}
        rows={rows.map(r => [r.source_row, r.plu, r.current_price, r.target_price, r.difference])}/>
    </>}
  </div>;
}

export function PromoResult({row}: {row: Task}) {
  const running = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => running.current?.abort(), []);
  const pruned = row.retention_state === 'DETAIL_PRUNED' || error === expired;
  async function download() {
    if (running.current) return;
    const controller = new AbortController();
    running.current = controller;
    setBusy(true);
    setError('');
    try {
      const blob = await promoApi(row.brand_id, controller.signal).download(row);
      controller.signal.throwIfAborted();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = 'AAPE-promo.zip';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof PromoError ? err.message : '下载中断，请核对权限后重新下载。');
    } finally {
      running.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  const result = row.result;
  return <section className="aape-review aape-card">
    <h3>{result.name} · {result.kind} · {row.store_name}</h3>
    <p>任务 {row.task_id} · 参活 {result.count} 款 · 新增或变更 {result.changed} 款 · 移出 {result.removed} 款</p>
    {pruned ? <p role="status">{expired}</p> : <>
      {row.state === 'COMPLETED' ? <>
        <p>已归档，未提交店铺。请手工核对导入包。</p>
        <button type="button" className="dw-button" disabled={busy} onClick={download}>{busy ? '正在校验文件…' : '下载导入包'}</button>
      </> : <p role="status">原单归档尚未确认，请稍后核对原单，勿重复提交。</p>}
      {error && <p role="alert">{error}</p>}
      {row.preview && <Comparison plan={row.preview}/>}
    </>}
  </section>;
}

export function PromoDetail({brand, taskId}: {brand: string; taskId: string}) {
  const [row, setRow] = useState<Task>();
  const [message, setMessage] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    promoApi(brand, signal).detail(taskId).then(data => {
      if (!signal.aborted) setRow(data);
    }).catch(err => {
      if (!signal.aborted) setMessage(err instanceof PromoError ? err.message : '暂时无法读取，请重新打开任务详情。');
    });
    return () => controller.abort();
  }, [brand, taskId]);
  if (message) return <p role="alert">{message}</p>;
  if (row?.task_id !== taskId || row.brand_id !== brand) return <p role="status">正在读取活动详情…</p>;
  return <PromoResult key={taskId} row={row}/>;
}

export default function AapePromoTaskDetailPanel({row}: WorkbenchDetailContext) {
  return <PromoDetail key={row.brand_id + ':' + row.task_id} brand={row.brand_id} taskId={row.task_id}/>;
}
