import {keepDialogTabFocus} from '../ui/dialogFocus';
import React, {useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {ApiError, coreRequest, type CorePage} from '../api/core';
import {brandName, type Brand} from './catalog';
import './feedback.css';

const categories = {problem: '使用问题', suggestion: '改进建议'};
const statuses = {new: '待处理', reviewing: '处理中', resolved: '已处理'};
type Category = keyof typeof categories;
type Status = keyof typeof statuses;
type ProcessingStatus = Exclude<Status, 'new'>;
interface Entry {
  id: string;
  category?: Category;
  content?: string;
  status: Status;
  reply?: string;
  created_at: string;
  brand_id?: string;
  application_id?: string;
  brand_name?: string;
  application_name?: string;
  scope_redacted?: boolean;
}
type FeedbackApplication = {application_id: string; name: string};
interface FeedbackProps {
  admin?: boolean;
  brands?: Brand[];
  currentBrandId?: string;
  directoryError?: string;
  retryDirectory?: () => void;
}
type DialogState = {kind: 'create'; trigger: HTMLElement} | {kind: 'record'; id: string; trigger: HTMLElement};
type FeedbackIntent = {id: string; category: Category; content: string; brand_id?: string; application_id?: string};
type ReplyIntent = {status: ProcessingStatus; reply: string};
const noBrands: Brand[] = [];
const employeePath = '/me/feedback';
const adminPath = '/admin/feedback';

function errorText(error: unknown, fallback: string) {
  if (!(error instanceof ApiError)) return fallback;
  return error.message + (error.requestId ? ' 问题编号 ' + error.requestId : '');
}

function isUnknown(error: unknown) {
  return !(error instanceof ApiError) || error.outcome === 'UNKNOWN';
}

function feedbackScope(entry: Entry) {
  if (entry.scope_redacted) return '原范围已不可用';
  if (entry.application_id) return [entry.brand_name || entry.brand_id, entry.application_name || entry.application_id].join(' · ');
  return entry.brand_name || entry.brand_id || '工作站通用';
}

function FeedbackStatus({state}: {state: Status}) {
  return <span className="feedback-status" data-state={state}>{statuses[state] ?? '状态待核实'}</span>;
}

function FeedbackTime({value}: {value: string}) {
  return <time className="feedback-time" dateTime={value}>{new Date(value).toLocaleString('zh-CN', {timeZone: 'Asia/Shanghai'})}</time>;
}

interface DialogProps {
  title: string; trigger: HTMLElement; fallback: React.RefObject<HTMLElement|null>; onClose: () => void;
  drawer?: boolean; busy?: boolean; dirty?: boolean; children: React.ReactNode;
}

function FeedbackDialog({title, trigger, fallback, onClose, drawer, busy, dirty, children}: DialogProps) {
  const titleId = useId();
  const element = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<HTMLElement|null>(null);
  const [discard, setDiscard] = useState(false);

  useLayoutEffect(() => {
    const dialog = element.current!;
    dialog.showModal();
    (dialog.querySelector<HTMLElement>('[data-feedback-focus]') ?? heading.current)?.focus();
    return () => {
      if (dialog.open) dialog.close();
      if (trigger.isConnected && trigger.getAttribute('aria-disabled') !== 'true') trigger.focus();
      else fallback.current?.focus();
    };
  }, [fallback, trigger]);
  useLayoutEffect(() => {
    if (discard) keepEditing.current?.focus();
    else if (previousFocus.current) {
      previousFocus.current.focus();
      previousFocus.current = null;
    }
  }, [discard]);

  function requestClose() {
    if (busy) return;
    if (!dirty) {onClose(); return;}
    if (!discard) previousFocus.current = element.current?.querySelector('textarea') ?? heading.current;
    setDiscard(true);
  }

  return <dialog onKeyDown={keepDialogTabFocus} ref={element} className="feedback-dialog" data-drawer={drawer ? '' : undefined} aria-labelledby={titleId}
    onCancel={event => {event.preventDefault(); requestClose();}}>
    <header><h2 id={titleId} ref={heading} tabIndex={-1}>{title}</h2>
      <button type="button" className="feedback-button" disabled={busy} onClick={requestClose}>关闭</button>
    </header>
    <div className="feedback-dialog-body">
      <div inert={discard || undefined}>{children}</div>
      {discard && <div className="feedback-discard">
        <p>有未保存的内容，要放弃吗？</p>
        <button type="button" ref={keepEditing} className="feedback-button" onClick={() => setDiscard(false)}>继续编辑</button>
        <button type="button" className="feedback-button" onClick={onClose}>放弃修改</button>
      </div>}
    </div>
  </dialog>;
}

type ComposeProps = Pick<FeedbackProps, 'currentBrandId'|'directoryError'|'retryDirectory'> &
  Pick<DialogProps, 'trigger'|'fallback'|'onClose'> &
  {brands: Brand[]; pending: React.RefObject<FeedbackIntent|null>; onSaved: () => void};
const pendingSubmit = '反馈结果待确认。可再次提交原反馈，系统会沿用同一反馈编号。';

function ComposeFeedback({brands, currentBrandId = '', directoryError, retryDirectory, pending, onSaved, ...dialog}: ComposeProps) {
  const [brandId, setBrandId] = useState(() => pending.current ? pending.current.brand_id ?? ':workstation' : currentBrandId);
  const [appId, setAppId] = useState(() => pending.current?.application_id ?? '');
  const [catalog, setCatalog] = useState<{brand: string; apps: FeedbackApplication[]; error?: string}|null>(null);
  const [attempt, setAttempt] = useState(0);
  const [category, setCategory] = useState<Category>(() => pending.current?.category ?? 'problem');
  const [content, setContent] = useState(() => pending.current?.content ?? '');
  const [sending, setSending] = useState(false);
  const [unknown, setUnknown] = useState(() => pending.current !== null);
  const [submitError, setSubmitError] = useState(() => pending.current ? pendingSubmit : '');
  const [contentError, setContentError] = useState(false);
  const sendingRef = useRef(false);
  const submission = useRef<{key: string; body: FeedbackIntent}|null>(null);
  const textArea = useRef<HTMLTextAreaElement>(null);
  const contentErrorId = useId();
  const selectedBrand = brands.find(brand => brand.brand_id === brandId);
  const appList = selectedBrand && catalog?.brand === brandId ? catalog : null;
  const application = appList?.apps.find(app => app.application_id === appId);
  const general = brandId === ':workstation';
  const targetReady = general || Boolean(selectedBrand && (!appId || application));
  const editingLocked = sending || unknown;
  useEffect(() => {
    if (!selectedBrand) {setCatalog(null); return;}
    const controller = new AbortController();
    const query = new URLSearchParams({brand_id: selectedBrand.brand_id});
    coreRequest<{items: FeedbackApplication[]}>('/me/feedback/applications?' + query, {signal: controller.signal}).then(({items: apps}) => {
      if (controller.signal.aborted) return;
      setCatalog({brand: selectedBrand.brand_id, apps});
    }).catch(() => {
      if (!controller.signal.aborted) setCatalog({brand: selectedBrand.brand_id, apps: [], error: '应用目录暂时无法读取。'});
    });
    return () => controller.abort();
  }, [selectedBrand, attempt]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (sendingRef.current || !unknown && !targetReady) return;
    const trimmed = content.trim();
    if (!trimmed) {setContentError(true); textArea.current?.focus(); return;}
    const target = application ? {brand_id: brandId, application_id: application.application_id} : selectedBrand ? {brand_id: brandId} : {};
    let body = pending.current;
    if (!body) {
      const key = JSON.stringify([category, trimmed, target]);
      if (submission.current?.key !== key) submission.current = {key, body: {id: crypto.randomUUID(), category, content: trimmed, ...target}};
      body = submission.current.body;
    }
    sendingRef.current = true;
    setSending(true);
    setSubmitError('');
    try {
      const saved = await coreRequest<Entry>(employeePath, {method: 'POST', body});
      if (saved?.id !== body.id || !Object.hasOwn(statuses, saved.status)) throw new ApiError(200, 'INVALID_RESPONSE', '', 'UNKNOWN');
      pending.current = null;
      onSaved();
    } catch (error) {
      const uncertain = isUnknown(error);
      pending.current = uncertain ? body : null;
      setUnknown(uncertain);
      setSubmitError(uncertain ? pendingSubmit : errorText(error, '提交失败，请检查后重试。'));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  return <FeedbackDialog {...dialog} title="提交反馈" busy={sending}
    dirty={!unknown && (Boolean(content.trim()) || category !== 'problem' || brandId !== currentBrandId || Boolean(appId))}>
    <form onSubmit={submit} noValidate>
      <label>反馈范围<select required disabled={editingLocked} value={brandId} onChange={event => {
        setBrandId(event.target.value); setAppId(''); setCatalog(null);
      }}>
        <option value="" disabled>请选择品牌或工作站</option><option value=":workstation">工作站通用</option>
        {brandId && !general && !selectedBrand && <option value={brandId} disabled>当前品牌不可用</option>}
        {brands.map(brand => <option key={brand.brand_id} value={brand.brand_id}>{brandName(brand)}</option>)}
      </select></label>
      {directoryError && <p role="status">{directoryError} <button type="button" className="feedback-button" onClick={retryDirectory}>刷新品牌</button></p>}
      {brandId && !general && <label>涉及应用<select value={appId} disabled={editingLocked || !selectedBrand || !appList || !appList.apps.length && !appId} onChange={event => setAppId(event.target.value)}>
        <option value="">{!selectedBrand ? '请选择可用品牌' : !appList ? '正在读取应用…' : appList.error ? '读取失败，可提交品牌反馈' : '品牌通用'}</option>
        {appId && !application && <option value={appId} disabled>原应用不可用，请重新选择</option>}
        {appList?.apps.map(app => <option key={app.application_id} value={app.application_id}>{app.name}</option>)}
      </select></label>}
      {appList?.error && <p role="alert">{appList.error} <button type="button" className="feedback-button" onClick={() => setAttempt(n => n + 1)}>重新读取应用</button></p>}
      <label>反馈类型<select disabled={editingLocked} value={category} onChange={event => setCategory(event.target.value as Category)}>
        <option value="problem">使用问题</option><option value="suggestion">改进建议</option>
      </select></label>
      <label>反馈内容<textarea ref={textArea} data-feedback-focus disabled={editingLocked} required maxLength={2000} value={content}
        aria-invalid={contentError || undefined} aria-describedby={contentError ? contentErrorId : undefined}
        onChange={event => {setContent(event.target.value); setContentError(false);}}/></label>
      {contentError && <p id={contentErrorId} className="feedback-field-error" role="alert">请填写反馈内容。</p>}
      {submitError && <p className="feedback-message" role="alert" data-pending={unknown || undefined}>{submitError}</p>}
      <button className="feedback-button" data-primary disabled={sending || !unknown && !targetReady}>{sending ? '正在提交…' : '提交反馈'}</button>
    </form>
  </FeedbackDialog>;
}

type RecordProps = Pick<DialogProps, 'trigger'|'fallback'|'onClose'> &
  {entry: Entry; admin: boolean; pending: Map<string, ReplyIntent>; onSaved: (entry: Entry) => void; onDenied: (message: string) => void};
const pendingReply = '处理结果待确认。可再次保存同一处理结果，系统会核对原记录。';

function FeedbackRecord({entry, admin, pending, onSaved, onDenied, ...dialog}: RecordProps) {
  const initialStatus = entry.status === 'new' ? 'reviewing' : 'resolved';
  const initialReply = entry.reply ?? '';
  const [status, setStatus] = useState<ProcessingStatus>(() => pending.get(entry.id)?.status ?? initialStatus);
  const [reply, setReply] = useState(() => pending.get(entry.id)?.reply ?? initialReply);
  const [saving, setSaving] = useState(false);
  const [unknown, setUnknown] = useState(() => pending.has(entry.id));
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState(() => pending.has(entry.id) ? pendingReply : '');
  const busy = useRef(false);
  const canHandle = admin && entry.status !== 'resolved' && !entry.scope_redacted;

  async function respond(event: React.FormEvent) {
    event.preventDefault();
    if (busy.current || conflict || !canHandle) return;
    busy.current = true;
    setSaving(true);
    setError('');
    const response = reply.trim();
    try {
      const updated = await coreRequest<Entry>(adminPath + '/' + encodeURIComponent(entry.id), {method: 'PATCH', body: {status, reply: response}});
      if (updated?.id !== entry.id || updated.status !== status || (updated.reply ?? '') !== response) {
        throw new ApiError(200, 'INVALID_RESPONSE', '', 'UNKNOWN');
      }
      pending.delete(entry.id);
      onSaved(updated);
    } catch (error) {
      const uncertain = isUnknown(error);
      if (uncertain) pending.set(entry.id, {status, reply: response});
      else pending.delete(entry.id);
      if (error instanceof ApiError && [401, 403].includes(error.status)) {
        onDenied(errorText(error, '当前账号无权处理反馈。'));
      } else if (error instanceof ApiError && error.status === 409) {
        setConflict(true);
        setUnknown(false);
        setError('这条反馈已更新。请关闭详情并刷新列表，再核对最新记录。');
      } else {
        setUnknown(uncertain);
        setError(uncertain ? pendingReply : errorText(error, '暂时无法保存，请检查后重试。'));
      }
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  return <FeedbackDialog {...dialog} title={canHandle ? '处理反馈' : '反馈详情'} drawer={admin} busy={saving}
    dirty={canHandle && !unknown && (reply !== initialReply || status !== initialStatus)}>
    <section className="feedback-record" aria-label="反馈记录">
      <p>{!entry.scope_redacted && entry.category && <>{categories[entry.category]} · </>}<FeedbackTime value={entry.created_at}/> <FeedbackStatus state={entry.status}/></p>
      {!entry.scope_redacted && entry.content && <p>{entry.content}</p>}
      <p>{feedbackScope(entry)}</p>
      {!entry.scope_redacted && entry.reply && <p>管理员回复：{entry.reply}</p>}
    </section>
    {canHandle && <form onSubmit={respond}>
      <label>处理状态<select disabled={saving || unknown || conflict} value={status} onChange={event => setStatus(event.target.value as ProcessingStatus)}>
        {entry.status === 'new' && <option value="reviewing">处理中</option>}<option value="resolved">已处理</option>
      </select></label>
      <label>给员工的回复<textarea disabled={saving || unknown || conflict} maxLength={2000} value={reply} onChange={event => setReply(event.target.value)}/></label>
      {error && <p className="feedback-message" role="alert" data-pending={unknown || undefined}>{error}</p>}
      <button className="feedback-button" data-primary disabled={saving || conflict}>{saving ? '正在保存…' : '保存处理结果'}</button>
    </form>}
  </FeedbackDialog>;
}

export default function EmployeeFeedback({admin = false, brands = noBrands, currentBrandId = '', directoryError, retryDirectory}: FeedbackProps) {
  const path = admin ? adminPath : employeePath;
  const [filter, setFilter] = useState<Status|''>('');
  const [rows, setRows] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<string|null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [dialog, setDialog] = useState<DialogState|null>(null);
  const request = useRef<AbortController|null>(null);
  const pendingSubmission = useRef<FeedbackIntent|null>(null);
  const pendingReplies = useRef(new Map<string, ReplyIntent>());
  const fallback = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const entry = dialog?.kind === 'record' ? rows.find(row => row.id === dialog.id) : undefined;

  function deny(message: string) {
    setRows([]);
    setCursor(null);
    setDialog(null);
    setNotice('');
    pendingReplies.current.clear();
    setLoadError(message);
  }

  async function read(next?: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setLoadError('');
    const query = new URLSearchParams();
    if (admin && filter) query.set('status', filter);
    if (next) query.set('cursor', next);
    const fetchPage = () => coreRequest<CorePage<Entry>>(path + (query.size ? '?' + query : ''), {signal: controller.signal});
    try {
      let page: CorePage<Entry>;
      try {
        page = await fetchPage();
      } catch (error) {
        if (controller.signal.aborted || !next || !admin || !filter ||
            !(error instanceof ApiError) || error.status !== 422 || error.code !== 'VALIDATION_ERROR') throw error;
        // A different administrator may have moved the last row out of this status.
        query.delete('cursor');
        next = undefined;
        setRows([]);
        setCursor(null);
        page = await fetchPage();
        if (!controller.signal.aborted) setNotice('反馈状态已变化，已重新读取列表。');
      }
      if (!controller.signal.aborted) {
        for (const row of page.items) {
          const intent = pendingReplies.current.get(row.id);
          if (intent && (row.status === 'resolved' || intent.status === row.status && intent.reply === (row.reply ?? ''))) pendingReplies.current.delete(row.id);
          if (pendingSubmission.current?.id === row.id) pendingSubmission.current = null;
        }
        setRows(previous => next ? [...previous, ...page.items.filter(row => !previous.some(item => item.id === row.id))] : page.items);
        setCursor(page.next_cursor ?? null);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = errorText(error, '反馈读取失败，请重试。');
        if (error instanceof ApiError && [401, 403].includes(error.status)) deny(message);
        else setLoadError(message);
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  useEffect(() => {void read(); return () => request.current?.abort();}, [path, filter]);

  function saveResponse(updated: Entry) {
    setDialog(null);
    setNotice('处理结果已保存。');
    if (filter && updated.status !== filter) {
      setRows(list => list.filter(item => item.id !== updated.id));
      setCursor(null);
      void read();
    } else setRows(list => list.map(item => item.id === updated.id ? updated : item));
  }

  return <section className="feedback-page" aria-labelledby={titleId}>
    <header className="feedback-heading">
      <h1 id={titleId} tabIndex={-1} ref={fallback}>{admin ? '问题处理' : '使用反馈'}</h1>
      {admin ? <label className="feedback-filter">反馈状态 <select value={filter} onChange={event => {
        request.current?.abort(); setRows([]); setCursor(null); setNotice(''); setFilter(event.target.value as Status|'');
      }}>
        <option value="">全部状态</option>{Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label> : <button type="button" className="feedback-button" data-primary
        onClick={event => {setNotice(''); setDialog({kind: 'create', trigger: event.currentTarget});}}>提交反馈</button>}
    </header>
    {notice && <p className="feedback-message" role="status">{notice}</p>}
    {loadError && <p className="feedback-message" role="alert">{loadError}</p>}
    {loading && <p role="status">正在读取反馈…</p>}
    <div className="feedback-table" tabIndex={0} role="region" aria-label={admin ? '收到的反馈列表' : '我的反馈列表'}>
      <table aria-label={admin ? '收到的反馈' : '我的反馈'} aria-busy={loading}>
        <thead><tr><th scope="col">类型</th><th scope="col">问题</th><th scope="col">状态</th><th scope="col">提交时间</th>
          {!admin && <th scope="col">管理员回复</th>}<th scope="col">操作</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.id}>
          <td>{!row.scope_redacted && row.category ? categories[row.category] : '—'}</td>
          <td><div className="feedback-preview">{row.scope_redacted ? '原范围已不可用' : row.content || '—'}</div></td>
          <td><FeedbackStatus state={row.status}/></td><td><FeedbackTime value={row.created_at}/></td>
          {!admin && <td><div className="feedback-preview">{row.scope_redacted ? '—' : row.reply || '暂无回复'}</div></td>}
          <td className="feedback-detail-cell">{row.scope_redacted ? '—' : <button type="button" className="feedback-button"
            onClick={event => setDialog({kind: 'record', id: row.id, trigger: event.currentTarget})}>
            {admin && row.status !== 'resolved' ? '处理反馈' : '查看详情'}
          </button>}</td>
        </tr>)}</tbody>
      </table>
      {!loading && !loadError && !rows.length && <p className="feedback-empty">
        {filter ? '没有符合当前状态的反馈。' : admin ? '暂未收到员工反馈。' : '你还没有提交反馈。'}
      </p>}
    </div>
    <div className="feedback-pagination">
      {cursor && <button type="button" className="feedback-button" disabled={loading} onClick={() => read(cursor)}>加载更多反馈</button>}
      <button type="button" className="feedback-button" disabled={loading} onClick={() => {setNotice(''); void read();}}>刷新</button>
    </div>
    {dialog?.kind === 'create' && !admin && <ComposeFeedback brands={brands} currentBrandId={currentBrandId} directoryError={directoryError}
      retryDirectory={retryDirectory} trigger={dialog.trigger} fallback={fallback} pending={pendingSubmission} onClose={() => setDialog(null)} onSaved={() => {
        setDialog(null); setNotice('反馈已提交，可在列表查看处理进度。'); void read();
      }}/>}
    {dialog?.kind === 'record' && entry && <FeedbackRecord entry={entry} admin={admin} trigger={dialog.trigger} fallback={fallback} pending={pendingReplies.current}
      onClose={() => setDialog(null)} onSaved={saveResponse} onDenied={deny}/>}
  </section>;
}
