import UiIcon from '../ui/UiIcon.jsx';
import React, { useEffect, useRef, useState } from 'react';
import {
  bindTask, bioreBrand, draftTask, previewMechanism, referenceId, reviewDevice, reviewState,
  taskDetail, taskOriginal, taskPage, uploadOriginal, type ReviewTask,
} from '../api/p4';
import type { Device, Mapping, Option, Preview, SourceFile, Upload } from '../api/biore-types';

const fields: Record<string, string> = {
  item_id: '商品 ID',
  sku_id: 'SKU',
  label: '商品名称',
  activity_price: '活动价',
  official_discount: '官方立减',
  item_discount: '店铺立减',
  coupon_discount: '商品券',
  target_price: '到手价',
  gift: '固定赠品',
};
const optional = ['sku_id', 'official_discount', 'item_discount', 'coupon_discount', 'gift'];
const emptyMapping: Mapping = { sheet: '', start_row: 1, end_row: 1, columns: {} };
const timeValue = (value?: string) => value?.slice(0, 16) ?? '';
const dateInShanghai = (value: string) => (value.length === 10 ? value + 'T00:00' : value) + ':00+08:00';
const message = (e: unknown) => (e instanceof Error ? e.message : '服务暂不可用，请稍后再试。');
const evidenceLabels: Record<string, string> = {
  ...fields,
  rule: '规则',
  raw: '原文',
  raw_text: '规则原文',
  source: '来源',
  expected: '表内要求',
  actual: '后台实配',
  status: '状态',
  reason: '判断依据',
  module: '核验项目',
  evidence_id: '证据编号',
  evidence_ref: '证据引用',
  captured_at: '采集时间',
  id: '编号',
  artifact_id: '文件摘要',
  entry_id: '商品记录',
  row: '行号',
  sheet: '工作表',
  cell: '单元格',
  threshold: '门槛',
  issues: '待确认',
  gifts: '赠品',
  difference: '差异',
  tolerance: '容差',
  channel: '渠道',
  details: '详情',
  start: '开始',
  end: '结束',
};
function evidenceValue(value: unknown): React.ReactNode {
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value))
    return value.length ? (
      <ul>
        {value.map((item, i) => (
          <li key={i}>{evidenceValue(item)}</li>
        ))}
      </ul>
    ) : (
      '—'
    );
  if (typeof value === 'object')
    return (
      <dl>
        {Object.entries(value).map(([key, field]) => (
          <React.Fragment key={key}>
            <dt>{evidenceLabels[key] || key}</dt>
            <dd>{evidenceValue(field)}</dd>
          </React.Fragment>
        ))}
      </dl>
    );
  return String(value);
}
export function EvidenceRows({ rows }: { rows: unknown[] }) {
  const [limit, setLimit] = useState(40);
  return (
    <>
      <ol>
        {rows.slice(0, limit).map((row, i) => {
          if (!row || typeof row !== 'object') return <li key={i}>{evidenceValue(row)}</li>;
          const r = row as Record<string, unknown>;
          const summary = [r.label, r.item_id, r.sku_id, r.module, r.status, r.reason, r.kind, r.threshold]
            .filter((v) => typeof v === 'string' || typeof v === 'number')
            .join(' · ');
          return (
            <li key={i}>
              <details>
                <summary>{summary || '查看规则与来源'}</summary>
                {evidenceValue(r)}
              </details>
            </li>
          );
        })}
      </ol>
      {limit < rows.length && (
        <button type="button" onClick={() => setLimit(limit + 40)}>
          显示更多记录（已显示 {limit} / {rows.length}）
        </button>
      )}
    </>
  );
}

interface Props {
  linkedTask: string | null;
  draftKey: string;
  employee: string;
  task: ReviewTask | null;
  disabled: boolean;
  assertCanWrite: () => void;
  initialPlannedTime?: string|null;
  fixedTiming?:boolean;
  preferredSheet?: string;
  onDenied: (error: unknown) => void;
  onDraft: (id: string) => void;
  onUpload: (task: ReviewTask,restoredDraft?:boolean) => void;
  start: (id: string, preview: Preview, dueAt?:string) => void;
}

interface PendingUpload extends SourceFile {
  key: string;
  task_id?: string;
}
function pendingUpload(draftKey: string): PendingUpload | null {
  const raw = localStorage.getItem(draftKey);
  if (!raw) return null;
  let value: PendingUpload;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !referenceId(value?.key) ||
    !/^[a-f0-9]{64}$/.test(value.sha256) ||
    typeof value.name !== 'string' ||
    !Number.isSafeInteger(value.size) ||
    value.size < 1 ||
    (value.task_id !== undefined && !referenceId(value.task_id))
  )
    return null;
  return value;
}
function sameFile(a: SourceFile | undefined, b: SourceFile) {
  return a?.sha256 === b.sha256 && a.name === b.name && a.size === b.size;
}
export default function BiorePreparation({
  draftKey, linkedTask, employee, task, disabled, assertCanWrite, initialPlannedTime, fixedTiming=false, preferredSheet, onDenied, onDraft, onUpload, start,
}: Props) {
  const [scheduled,setScheduled]=useState(Boolean(initialPlannedTime));
  const [dueAt,setDueAt]=useState(initialPlannedTime ?? '');
  const [upload, setUpload] = useState<Upload | null>(null);
  const [device, setDevice] = useState<Device | null>(null);
  const legacyDevice = Boolean(task && task.calculation_owner !== 'functions');
  const canSchedule=legacyDevice||task?.employee_collection===true;
  const [mapping, setMapping] = useState<Mapping>(emptyMapping);
  const [absent, setAbsent] = useState<string[]>([]);
  const [shop, setShop] = useState('碧柔官方旗舰店');
  const [period, setPeriod] = useState({ start: '', end: '' });
  const [priceTolerance, setPriceTolerance] = useState('10');
  const [stockRemaining, setStockRemaining] = useState('100');
  const [giftSheets, setGiftSheets] = useState<string[] | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const operation = useRef<AbortController | null>(null);
  const restored = useRef(false);
  const sourceFile = useRef('');
  const activeBinding = useRef<{ id: string; expiresAt: number } | null>(null);
  async function ensureBinding(id: string, signal: AbortSignal) {
    const binding = activeBinding.current;
    if (binding?.id !== id || binding.expiresAt <= Date.now()) {
      assertCanWrite();
      const expiresAt = await bindTask(id, signal);
      if (!signal.aborted) activeBinding.current = { id, expiresAt };
    }
  }
  function applyOption(option: Option | undefined, sheet: string) {
    setMapping(
      option
        ? {
            sheet: option.sheet,
            start_row: option.start_row,
            end_row: option.end_row,
            columns: { ...option.columns },
            block_id: option.block_id,
            row_numbers: Array.isArray(option.row_numbers) ? option.row_numbers : undefined,
          }
        : { ...emptyMapping, sheet },
    );
    setPeriod({ start: timeValue(option?.period?.start), end: timeValue(option?.period?.end) });
    setAbsent([]);
    setPreview(null);
  }
  function applyUpload(data: Upload) {
    setUpload(data);
    setGiftSheets(null);
    const preferred = preferredSheet && data.sheets.includes(preferredSheet)
      ? data.options.filter(option=>option.sheet===preferredSheet) : [];
    if (preferred.length===1) {
      applyOption(preferred[0],preferred[0].sheet);
      return;
    }
    applyOption(
      data.options.find((o) => o.id === data.recommended_id) ?? data.options[0],
      data.sheets[0] || '',
    );
  }
  useEffect(() => {
    const source = task && reviewState(task) === 'AWAITING_CONFIRMATION' ? taskOriginal(task) : null;
    const key = source && task ? task.task_id + ':' + source.file_id : '';
    if (key === sourceFile.current) return;
    sourceFile.current = key;
    if (source) applyUpload(source);
    else {
      setUpload(null);
      setPreview(null);
    }
  }, [task]);
  useEffect(() => {
    if (!legacyDevice) return;
    const c = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function deviceStatus() {
      try {
        const d = await reviewDevice(c.signal);
        if (!c.signal.aborted) setDevice(d);
      } catch (e) {
        if (!c.signal.aborted) {
          onDenied(e);
          setDevice(null);
        }
      }
      if (!c.signal.aborted) timer = setTimeout(deviceStatus, 10000);
    }
    void deviceStatus();
    return () => {
      c.abort();
      clearTimeout(timer);
    };
  }, [onDenied, legacyDevice]);
  useEffect(() => {
    const c = new AbortController();
    async function restore() {
      if (linkedTask || restored.current) return;
      try {
        const pending = pendingUpload(draftKey);
        if (!pending) return;
        if (referenceId(pending.task_id)) {
          if (!task && !operation.current) onDraft(pending.task_id);
          return;
        }
        const page = await taskPage(employee, c.signal, { idempotency_key: pending.key });
        if (c.signal.aborted || operation.current) return;
        const found = page.items.find((row) => row.idempotency_key === pending.key && sameFile(row.source, pending));
        if (found) {
          localStorage.setItem(draftKey, JSON.stringify({ ...pending, task_id: found.task_id }));
          if (!task) onUpload(found,true);
        }
      } catch (e) {
        if (!c.signal.aborted && !operation.current) onDenied(e);
      }
    }
    void restore().finally(() => {
      if (!c.signal.aborted) restored.current = true;
    });
    return () => c.abort();
  }, [draftKey, linkedTask, employee, onDenied, onDraft, onUpload, task]);
  useEffect(() => () => operation.current?.abort(), []);
  async function readFile(file: File) {
    operation.current?.abort();
    const c = new AbortController();
    operation.current = c;
    setError('');
    let id: string | undefined;
    let original: SourceFile | undefined;
    let uploadKey: string | undefined;
    const clearPending = () => {
      try {
        if (pendingUpload(draftKey)?.key === uploadKey) localStorage.removeItem(draftKey);
      } catch {
        // The reported task remains reachable by its URL.
      }
    };
    try {
      assertCanWrite();
      if (!/\.xlsx$/i.test(file.name) || file.size === 0 || file.size > 10485760)
        throw Error('请选择不超过 10 MiB 的 XLSX 机制表。');
      setBusy('正在确认原表并建立复查任务…');
      const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      const sha256 = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
      if (c.signal.aborted) return;
      const source = { name: file.name, size: file.size, sha256 };
      original = source;
      const previous = pendingUpload(draftKey);
      const pending = linkedTask && previous?.task_id !== linkedTask ? null : previous;
      if (task && reviewState(task) === 'AWAITING_UPLOAD' && sameFile(task.source, source)) id = task.task_id;
      if (pending && !pending.task_id && !sameFile(pending, source)) {
        throw Error('请先重新选择上次的机制表，核对原上传任务。');
      }
      const saved = pending && sameFile(pending, source) ? pending : { ...source, key: crypto.randomUUID() };
      uploadKey = saved.key;
      id = id || saved.task_id;
      localStorage.setItem(draftKey, JSON.stringify({ ...saved, task_id: id }));

      setUpload(null);
      setPreview(null);
      if (!id) {
        try {
          assertCanWrite();
          id = await draftTask(source, saved.key, c.signal);
        } catch (error) {
          if (c.signal.aborted) return;
          const page = await taskPage(employee, c.signal, { idempotency_key: saved.key }).catch(() => null);
          const existingDraft = page?.items.find((row) =>
            row.idempotency_key === saved.key && sameFile(row.source, source));
          if (!existingDraft) throw error;
          id = existingDraft.task_id;
        }
        if (c.signal.aborted) return;
        localStorage.setItem(draftKey, JSON.stringify({ ...saved, task_id: id }));
      }
      onDraft(id);
      setBusy('正在保存原表并解析机制表…');
      await ensureBinding(id, c.signal);
      assertCanWrite();
      const stored = await uploadOriginal(id, file, employee, c.signal);
      if (c.signal.aborted) return;
      if (!sameFile(stored.source, source)) throw Error('任务回执与选中的原表不一致。');
      onUpload(stored);
      clearPending();
    } catch (e) {
      if (c.signal.aborted) return;
      onDenied(e);
      const existing = id ? await taskDetail(id, employee, c.signal).catch(() => null) : null;
      if (c.signal.aborted) return;
      if (existing && original && sameFile(existing.source, original) && taskOriginal(existing)) {
        onUpload(existing);
        clearPending();
      } else setError(message(e));
    } finally {
      if (!c.signal.aborted) {
        operation.current = null;
        setBusy('');
      }
    }
  }
  const previewTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const validScope = Boolean(
    shop.trim() &&
      mapping.sheet &&
      period.start &&
      period.end &&
      period.start <= period.end &&
      priceTolerance &&
      Number(priceTolerance) >= 0 &&
      stockRemaining &&
      Number.isInteger(Number(stockRemaining)) &&
      Number(stockRemaining) >= 0 &&
      mapping.start_row >= 1 &&
      mapping.end_row >= mapping.start_row,
  );
  useEffect(() => {
    if (upload && validScope && !disabled) previewTimer.current = setTimeout(() => void inspect(), 450);
    return () => clearTimeout(previewTimer.current);
  }, [
    upload,
    validScope,
    disabled,
    mapping,
    period,
    absent,
    priceTolerance,
    stockRemaining,
    giftSheets,
    shop,
    task?.task_id,
  ]);
  async function inspect() {
    clearTimeout(previewTimer.current);
    if (!upload || !task || reviewState(task) !== 'AWAITING_CONFIRMATION') return;
    operation.current?.abort();
    const c = new AbortController();
    operation.current = c;
    setPreview(null);
    setBusy('正在核对商品与规则…');
    setError('');
    try {
      await ensureBinding(task.task_id, c.signal);
      assertCanWrite();
      const data = await previewMechanism(
        task.task_id,
        {
          ...mapping,
          row_numbers: mapping.row_numbers?.filter(
            (row) => row >= mapping.start_row && row <= mapping.end_row,
          ),
          columns: Object.fromEntries(Object.entries(mapping.columns).filter(([, v]) => v)),
          absent_fields: absent,
          price_tolerance: priceTolerance,
          stock_remaining: Number(stockRemaining),
          gift_rule_sources: giftSheets?.map((sheet) => ({ artifact_id: upload.sha256, sheet })),
          phase_start: dateInShanghai(period.start),
          phase_end: dateInShanghai(period.end),
          shop_id: shop.trim(),
        },
        c.signal,
      );
      if (!c.signal.aborted) setPreview(data);
    } catch (e) {
      if (!c.signal.aborted) {
        onDenied(e);
        setError(message(e));
      }
    } finally {
      if (!c.signal.aborted) setBusy('');
    }
  }
  return (
    <section className="biore-card biore-preparation" aria-label="准备复查">
      <header className="biore-card-heading">
        <h4><UiIcon name="upload" />准备复查</h4>
      </header>
      {legacyDevice && <div className="biore-device">
        <p role="status" data-ready={device?.state === 'READY'}>
          {device?.state === 'READY' ? '助手已连接' : device?.message || '暂未确认助手连接'}
        </p>
        {device?.state !== 'READY' && (
          <details>
            <summary>首次连接或恢复助手</summary>
            <a href={'/downloads?brand_id=' + bioreBrand}>打开碧柔品牌工具集</a>
            <p>
              在本机打开公司分发的碧柔复查程序，在已登录千牛与 OMS 的 Chrome
              中启用配套的碧柔助手。首次使用时，从本机程序复制连接码，在扩展中完成配对，保留本机程序运行。连接后回到本页继续。
            </p>
          </details>
        )}
      </div>}
      <fieldset className="biore-form" disabled={disabled || !!busy}>
        <legend className="biore-visually-hidden">本期机制表</legend>
        <label className="biore-upload">
          <span>上传机制表（XLSX）</span>
          <input
            type="file"
            accept=".xlsx"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void readFile(f);
            }}
          />
        </label>
        {task?.source && reviewState(task) === 'AWAITING_UPLOAD' && (
          <p>请重新选择 {task.source.name}，沿用任务 {task.task_id} 继续上传。</p>
        )}
        {upload && (
          <>
            <p>
              {upload.name} · {(upload.size / 1024).toFixed(1)} KiB
            </p>
            <fieldset className="biore-fields" onChange={() => setPreview(null)}>
              <legend>核对范围和规则</legend>
              <label>
                店铺名称
                <input readOnly={task?.employee_collection===true} value={shop} onChange={(e) => setShop(e.target.value)} />
              </label>
              <label>
                商品工作表
                <select
                  value={mapping.sheet}
                  onChange={(e) =>
                    applyOption(
                      upload.options.find((o) => o.sheet === e.target.value),
                      e.target.value,
                    )
                  }
                >
                  {upload.sheets.map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </label>
              {upload.options.filter((o) => o.sheet === mapping.sheet).length > 1 && (
                <label>
                  使用识别范围
                  <select
                    defaultValue=""
                    onChange={(e) =>
                      applyOption(
                        upload.options.find((o) => o.id === e.target.value),
                        mapping.sheet,
                      )
                    }
                  >
                    <option value="" disabled>
                      选择范围
                    </option>
                    {upload.options
                      .filter((o) => o.sheet === mapping.sheet)
                      .map((o) => (
                        <option key={o.id} value={o.id}>
                          第 {o.start_row}–{o.end_row} 行
                        </option>
                      ))}
                  </select>
                </label>
              )}
              {(['start_row', 'end_row'] as const).map((key, i) => (
                <label key={key}>
                  {i ? '结束行' : '起始行'}
                  <input
                    type="number"
                    min={1}
                    value={mapping[key]}
                    onChange={(e) => setMapping({ ...mapping, [key]: Number(e.target.value) })}
                  />
                </label>
              ))}
              {(['start', 'end'] as const).map((key, i) => (
                <label key={key}>
                  {i ? '活动结束（北京时间）' : '活动开始（北京时间）'}
                  <input
                    type="datetime-local"
                    value={period[key]}
                    onChange={(e) => setPeriod({ ...period, [key]: e.target.value })}
                  />
                </label>
              ))}
              <details>
                <summary>核对字段对应的列</summary>
                {Object.entries(fields).map(([key, title]) => (
                  <div key={key}>
                    <label>
                      {title}列
                      <input
                        value={mapping.columns[key] || ''}
                        disabled={absent.includes(key)}
                        maxLength={3}
                        onChange={(e) =>
                          setMapping({
                            ...mapping,
                            columns: { ...mapping.columns, [key]: e.target.value.toUpperCase() },
                          })
                        }
                      />
                    </label>
                    {optional.includes(key) && (
                      <label>
                        <input
                          type="checkbox"
                          checked={absent.includes(key)}
                          onChange={(e) => {
                            setAbsent(e.target.checked ? [...absent, key] : absent.filter((f) => f !== key));
                            if (e.target.checked)
                              setMapping({ ...mapping, columns: { ...mapping.columns, [key]: '' } });
                          }}
                        />
                        本表无{title}
                      </label>
                    )}
                  </div>
                ))}
              </details>
              <details>
                <summary>核对价格、券量和加赠来源</summary>
                <label>
                  到手价容差（元）
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={priceTolerance}
                    onChange={(e) => setPriceTolerance(e.target.value)}
                  />
                </label>
                <label>
                  余券预警数量
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={stockRemaining}
                    onChange={(e) => setStockRemaining(e.target.value)}
                  />
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={giftSheets !== null}
                    onChange={(e) => setGiftSheets(e.target.checked ? [] : null)}
                  />
                  手动选择加赠规则工作表
                </label>
                {giftSheets !== null &&
                  upload.sheets.map((sheet) => (
                    <label key={sheet}>
                      <input
                        type="checkbox"
                        checked={giftSheets.includes(sheet)}
                        onChange={(e) =>
                          setGiftSheets(
                            e.target.checked ? [...giftSheets, sheet] : giftSheets.filter((s) => s !== sheet),
                          )
                        }
                      />
                      {sheet}
                    </label>
                  ))}
              </details>
            </fieldset>
            <button className="biore-primary" type="button" disabled={!validScope} onClick={inspect}>
              预览商品和规则
            </button>
          </>
        )}
        {preview && (
          <>
            <h4>
              已读取 {preview.entries.length} 条商品记录、{preview.gift_rules.length} 条赠品规则
            </h4>
            <details>
              <summary>输入及规则摘要</summary>
              <dl>
                <dt>原表 SHA-256</dt>
                <dd>{upload?.sha256}</dd>
                <dt>规则 SHA-256</dt>
                <dd>{preview.standard.sha256}</dd>
              </dl>
            </details>
            <details open>
              <summary>商品与 SKU</summary>
              <EvidenceRows rows={preview.entries} />
            </details>
            <details>
              <summary>赠品规则</summary>
              <EvidenceRows rows={preview.gift_rules} />
            </details>
            <p>
              按同一卖家账号购买单件 SKU 的后台普惠券后价核对。映射的优惠空值按
              0、固定赠品空值按无处理。到手价容差 {priceTolerance} 元，余券不超过 {stockRemaining} 张时预警。
            </p>
            {preview.warnings.map((s, i) => (
              <p key={i}>{s}</p>
            ))}
            {canSchedule && <label>执行方式<select disabled={fixedTiming} value={scheduled?'scheduled':'now'} onChange={e=>setScheduled(e.target.value==='scheduled')}><option value="now">立即执行</option><option value="scheduled">定时执行</option></select></label>}
            {canSchedule && scheduled && <label>复查执行时间（本机时区）<input disabled={fixedTiming} type="datetime-local" value={dueAt} onChange={e=>setDueAt(e.target.value)}/></label>}
            <button
              type="button"
              className="biore-primary"
              disabled={(canSchedule && scheduled && !(Date.parse(dueAt)>Date.now())) || !task || !preview.entries.length || (legacyDevice && device?.state !== 'READY') || (!legacyDevice && shop.trim() !== '碧柔官方旗舰店')}
              onClick={() => task && start(task.task_id, preview, canSchedule && scheduled ? new Date(dueAt).toISOString() : undefined)}
            >
              {canSchedule ? (scheduled ? '确认并安排复查' : '确认并开始复查') : '确认标准并准备采集'}
            </button>
          </>
        )}
      </fieldset>
      {busy && <p role="status">{busy}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
