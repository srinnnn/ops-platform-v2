import {useEffect, useRef, useState} from 'react';
import type {WorkbenchLaunchContext} from '../../../workspace/appRegistry';
import {explain, ReviewError} from '../api';
import {AF_HCO_BRAND_CODE_BY_ID, isAfHcoBrandId} from '../constants';
import {dailyReport, type Report} from './api';
import {DailyResult} from './AfHcoDailyTaskDetailPanel';

type Period = 'current' | 'prior';
const kinds = {traffic: '流量表', orders: '订单表', refunds: '退款表', prices: '价格表'} as const;
type Kind = keyof typeof kinds;

function Uploads({period, includePrices}: {period: Period; includePrices: boolean}) {
  const [counts, setCounts] = useState<Partial<Record<Kind, number>>>({});
  const current = period === 'current';
  return <fieldset className="af-daily-period">
    <legend>{current ? '本期' : '同期（可选）'}</legend>
    <p>{current ? '无取消也请上传含表头的空退款表。' : '未上传同期退款表时，取消后同比显示“暂无”。'}</p>
    {(Object.keys(kinds) as Kind[]).map(kind => {
      const id = period + '-' + kind;
      const count = counts[kind] ?? 0;
      return <div key={kind}>
        <label>{kinds[kind]}{kind === 'prices' && !includePrices && '（补充性别，可选）'}
          <input name={id} type="file" accept=".xlsx" multiple={kind !== 'orders'}
            required={current && (kind !== 'prices' || includePrices)}
            onChange={e => setCounts({...counts, [kind]: e.target.files?.length ?? 0})}/>
        </label>
        {kind === 'refunds' && count > 0 && <label>退款导出时间（北京时间）
          <input name={id + '-time'} type="datetime-local" step="1" required/>
        </label>}
        {(kind === 'prices' || kind === 'traffic') && Array.from({length: count}, (_, index) =>
          <label key={index}>{kinds[kind]} {index + 1} 的工作表名称
            <input name={id + '-' + index + '-sheet'} required maxLength={31}
              defaultValue={kind === 'traffic' ? '流量' : '价格'}/>
          </label>)}
      </div>;
    })}
  </fieldset>;
}

function buildUpload(form: HTMLFormElement, store: string) {
  const fields = new FormData(form);
  const result = new FormData();
  const report_date = String(fields.get('day'));
  const comparison_date = String(fields.get('comparison') || '') || undefined;
  let total = 0;
  function period(name: Period) {
    const year = name === 'current' ? Number(report_date.slice(0, 4)) :
      comparison_date ? Number(comparison_date.slice(0, 4)) : Number(report_date.slice(0, 4)) - 1;
    function upload(kind: Kind) {
      const prefix = name + '-' + kind;
      const input = form.elements.namedItem(prefix) as HTMLInputElement;
      return Array.from(input.files ?? [])
        .map((file, index) => {
          if (!file.name.toLowerCase().endsWith('.xlsx') || !file.size || file.size > 10 * 1024 ** 2)
            throw new ReviewError('请上传非空 .xlsx 文件，每个文件不超过 10 MiB。');
          total += file.size;
          const slot = prefix + '-' + index;
          result.set(slot, file);
          return {slot, sheet_name: String(fields.get(slot + '-sheet') ?? '').trim()};
        });
    }
    const traffic = upload('traffic');
    const orders = upload('orders')[0]?.slot;
    const refunds = upload('refunds').map(file => file.slot);
    const prices = upload('prices').map(file => ({...file, period_year: year}));
    if (name === 'prior' && !orders && !traffic.length && !refunds.length && !prices.length) return undefined;
    const cutoff = fields.get(name + '-refunds-time');
    return {traffic, orders, refunds, prices, refund_exported_at: cutoff ? cutoff + '+08:00' : undefined};
  }
  const manifest = {
    report_date, comparison_date, include_rprl: fields.has('rprl'),
    confirmed_store: store, files_complete: fields.has('confirmed'),
    current: period('current'), prior: period('prior'),
  };
  if (Array.from(result.keys()).length > 20 || total > 32 * 1024 ** 2)
    throw new ReviewError('一次最多上传 20 个文件，合计不超过 32 MiB。');
  result.set('manifest', JSON.stringify(manifest));
  return result;
}

export default function AfHcoDailyLaunchPanel(context: WorkbenchLaunchContext) {
  const {brandId, employee} = context;
  if (!employee || !isAfHcoBrandId(brandId)) return <p role="alert">请重新登录并核对店铺。</p>;
  return <Launch key={employee + brandId} {...context} store={AF_HCO_BRAND_CODE_BY_ID[brandId] + '微信小程序旗舰店'}/>;
}

function Launch({employee, brandId, application, plannedTime, notify, sensitive, store}: WorkbenchLaunchContext & {store: string}) {
  const [prices, setPrices] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState<Report>();
  const [pending, setPending] = useState<{key: string; form: FormData}>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const canDownload = application.actions.includes('file.download');
  const permitted = ['execute', 'file.upload'].every(action => application.actions.includes(action));
  const blocked = sensitive || plannedTime || notify;
  const valid = report?.state === 'PARTIAL' || report?.state === 'COMPLETED';
  async function run(form: HTMLFormElement, submit: boolean) {
    if (request.current || (submit && (!permitted || blocked))) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const data = pending ?? {form: buildUpload(form, store), key: submit ? crypto.randomUUID() : undefined};
      if (data.key) setPending({key: data.key, form: data.form});
      const response = await dailyReport(brandId, controller.signal, {...data, employee});
      setReport(response);
      setPending(undefined);
    } catch (reason) {
      if (!controller.signal.aborted) setError(explain(reason));
    } finally {
      request.current = null;
      setBusy(false);
    }
  }
  if (report?.task_id) return <section className="af-daily">
    <h3>{store}</h3>
    <DailyResult report={report} canDownload={canDownload}/>
  </section>;
  return <section className="af-daily">
    <h3>每日报数 · {store}</h3>
    <p>上传 .xlsx 原表，最多 20 个，单个不超过 10 MiB，总计不超过 32 MiB。订单和退款工作表请分别命名为“订单”和“退款单”。</p>
    <form onSubmit={e => {e.preventDefault(); void run(e.currentTarget, Boolean(valid));}}
      onChange={() => {setReport(undefined); setError('');}}>
      <fieldset disabled={busy || !!pending}>
        <div className="af-daily-actions">
          <label>支付日<input type="date" name="day" required/></label>
          <label>对比日（可选）<input type="date" name="comparison"/></label>
          <label><input type="checkbox" name="rprl" checked={prices} onChange={e => setPrices(e.target.checked)}/>拆分 RP/RL</label>
        </div>
        <div className="af-daily-periods">
          <Uploads period="current" includePrices={prices}/>
          <Uploads period="prior" includePrices={prices}/>
        </div>
        <label><input type="checkbox" name="confirmed" required/>我确认原表属于{store}，本期订单与退款范围完整</label>
      </fieldset>
      {report && <DailyResult report={report} canDownload={false}/>}
      {!permitted && <p role="status">当前可预览，正式报数需执行和文件上传权限。</p>}
      {blocked && <p role="alert">日报只支持立即报数，请取消定时、提醒和敏感操作选项。</p>}
      {error && <p role="alert">{error}{pending && ' 请保留原任务，使用原文件和原任务编号继续。'}</p>}
      <button type="submit" className="dw-button" disabled={busy || (valid && (!permitted || !!blocked))}>
        {busy ? '正在处理…' : pending ? '继续原任务' : valid ? '生成并归档日报' : '校验并预览'}
      </button>
    </form>
  </section>;
}
