import React, { useEffect, useRef, useState } from 'react';
import { ApiError, coreRequest, type CorePage } from '../api/core';
import {brandName, type Brand} from './catalog';
import './feedback.css';

const categories = {problem: '使用问题', suggestion: '改进建议'};
const statuses = {new: '待处理', reviewing: '处理中', resolved: '已处理'};
type Category = keyof typeof categories;
type Status = keyof typeof statuses;
interface Entry {
  id: string;
  category: Category;
  content: string;
  status: Status;
  reply: string;
  created_at: string;
  brand_id?: string;
  application_id?: string;
  brand_name?: string;
  application_name?: string;
}

function FeedbackRecord({entry, admin, onSave}: {
  entry: Entry; admin: boolean; onSave: (entry: Entry) => void;
}) {
  const [reply, setReply] = useState(entry.reply || '');
  const [status, setStatus] = useState<'reviewing'|'resolved'>(entry.status === 'new' ? 'reviewing' : 'resolved');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function respond(event: React.FormEvent) {
    event.preventDefault();
    if (saving || !reply.trim()) return;
    setSaving(true);
    setError('');
    try {
      const updated = await coreRequest<Entry>('/admin/feedback/' + entry.id, {
        method: 'PATCH', body: {status, reply: reply.trim()},
      });
      onSave(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : '处理结果未能确认，请刷新核对。');
    } finally { setSaving(false); }
  }
  return <article className="dw-surface fb-card">
    <header><strong>{categories[entry.category]}</strong><span>{statuses[entry.status]}</span>
      <time dateTime={entry.created_at}>{new Date(entry.created_at).toLocaleString('zh-CN')}</time></header>
    <p className="fb-target">{entry.application_id
      ? [entry.brand_name || entry.brand_id, entry.application_name || entry.application_id].join(' · ')
      : '未关联具体应用'}</p>
    <p>{entry.content}</p>
    {entry.reply && <p><strong>处理回复　</strong>{entry.reply}</p>}
    {admin && entry.status !== 'resolved' && <details>
      <summary>处理反馈</summary>
      <form onSubmit={respond}>
        <label>处理状态<select value={status} onChange={e=>setStatus(e.target.value as typeof status)}>
          {entry.status==='new' && <option value="reviewing">处理中</option>}<option value="resolved">已处理</option>
        </select></label>
        <label>给员工的回复<textarea required maxLength={2000} value={reply} onChange={e=>setReply(e.target.value)}/></label>
        <button className="dw-button" disabled={saving || !reply.trim()}>保存处理结果</button>
        {error && <p role="alert">{error}</p>}
      </form>
    </details>}
  </article>;
}

type FeedbackApplication = {application_id:string;name:string};
interface FeedbackProps {
  admin?: boolean;
  brands?: Brand[];
  currentBrandId?: string;
  directoryError?: string;
  retryDirectory?: () => void;
}
const noBrands: Brand[] = [];
export default function EmployeeFeedback({admin=false,brands=noBrands,currentBrandId='',directoryError,retryDirectory}: FeedbackProps) {
  const [brandId, setBrandId] = useState(currentBrandId);
  const [appId, setAppId] = useState('');
  const [catalog, setCatalog] = useState<{brand:string; apps:FeedbackApplication[]; error?:string} | null>(null);
  const [attempt, setAttempt] = useState(0);
  const selectedBrand = brands.find(b=>b.brand_id===brandId);
  useEffect(()=>{
    if (!selectedBrand) {setCatalog(null);return;}
    const c = new AbortController();
    const query = new URLSearchParams({brand_id:selectedBrand.brand_id});
    coreRequest<{items:FeedbackApplication[]}>('/me/feedback/applications?'+query,{signal:c.signal}).then(({items:apps})=>{
      if (c.signal.aborted) return;
      setCatalog({brand:selectedBrand.brand_id,apps});
      setAppId(previous=>apps.some(app=>app.application_id===previous)?previous:'');
    }).catch(()=>{
      if (!c.signal.aborted) setCatalog({brand:selectedBrand.brand_id,apps:[],error:'应用目录暂时无法读取。'});
    });
    return ()=>c.abort();
  },[selectedBrand,attempt]);
  const appList = selectedBrand && catalog?.brand===brandId ? catalog : null;
  const application = appList?.apps.find(app=>app.application_id===appId);
  const general = brandId===':workstation';
  const targetReady = general || Boolean(application);

  const path = admin ? '/admin/feedback' : '/me/feedback';
  const [rows, setRows] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<string|null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [category, setCategory] = useState<Category>('problem');
  const [content, setContent] = useState('');
  const [sending, setSending] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const request = useRef<AbortController|null>(null);
  const submission = useRef<{key:string; id:string}|null>(null);

  async function read(next?: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setLoadError('');
    try {
      const page = await coreRequest<CorePage<Entry>>(path + (next ? '?cursor='+encodeURIComponent(next) : ''), {signal:controller.signal});
      if (!controller.signal.aborted) {
        setRows(previous=> next ? [...previous, ...page.items.filter(row=>!previous.some(item=>item.id===row.id))] : page.items);
        setCursor(page.next_cursor ?? null);
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        if (e instanceof ApiError && [401,403].includes(e.status)) {
          setRows([]);
          setCursor(null);
        }
        setLoadError(e instanceof Error ? e.message : '反馈读取失败，请重试。');
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  useEffect(()=>{void read(); return ()=>request.current?.abort();},[path]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (sending || !content.trim() || !targetReady) return;
    const target = application ? {brand_id:brandId, application_id:application.application_id} : {};
    const key = JSON.stringify([category,content.trim(),target]);
    if (submission.current?.key !== key) submission.current = {key,id:crypto.randomUUID()};
    setSending(true);
    setNotice('');
    setSubmitError('');
    try {
      await coreRequest<Entry>(path, {method:'POST',body:{id:submission.current.id,category,content:content.trim(),...target}});
      submission.current=null;
      setContent('');
      setNotice('反馈已提交，可在下方查看处理进展。');
      await read();
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : '提交结果未能确认，请刷新核对。');
    } finally { setSending(false); }
  }
  return <div className="fb-section">
    {!admin && <form className="dw-surface fb-card" onSubmit={submit}>
      <label>反馈范围<select required disabled={sending} value={brandId} onChange={e=>{setBrandId(e.target.value);setAppId('');setCatalog(null);}}>
        <option value="" disabled>请选择品牌或工作站</option><option value=":workstation">工作站通用</option>
        {brandId && !general && !selectedBrand && <option value={brandId} disabled>当前品牌不可用</option>}
        {brands.map(brand=><option key={brand.brand_id} value={brand.brand_id}>{brandName(brand)}</option>)}
      </select></label>
      {directoryError && <p role="status">{directoryError} <button type="button" className="dw-button" onClick={retryDirectory}>刷新品牌</button></p>}
      {brandId && !general && <label>涉及应用<select required value={appId} disabled={sending || !appList?.apps.length} onChange={e=>setAppId(e.target.value)}>
        <option value="" disabled>{!selectedBrand?'请选择可用品牌':!appList?'正在读取应用…':appList.error?'读取失败':appList.apps.length?'请选择应用':'当前品牌暂无可选应用'}</option>
        {appList?.apps.map(app=><option key={app.application_id} value={app.application_id}>{app.name}</option>)}
      </select></label>}
      {appList?.error && <p role="alert">{appList.error} <button type="button" className="dw-button" onClick={()=>setAttempt(n=>n+1)}>重新读取应用</button></p>}
      <label>反馈类型<select disabled={sending} value={category} onChange={e=>setCategory(e.target.value as Category)}>
        <option value="problem">使用问题</option><option value="suggestion">改进建议</option>
      </select></label>
      <label>反馈内容<textarea disabled={sending} required maxLength={2000} value={content} onChange={e=>setContent(e.target.value)}
        placeholder="在哪个页面，遇到了什么问题，或者希望怎样改进？"/></label>
      <button className="dw-button" disabled={sending || !content.trim() || !targetReady}>{sending?'正在提交…':'提交反馈'}</button>
      {submitError && <p role="alert">{submitError}</p>}
    </form>}
    {notice && <p role="status">{notice}</p>}
    <div className="dw-section-head"><h2>{admin?'收到的反馈':'我的反馈'}</h2><button className="dw-button" disabled={loading} onClick={()=>read()}>刷新</button></div>
    {loadError && <p role="alert">{loadError}</p>}
    {loading && <p role="status">正在读取反馈…</p>}
    {!loading && !loadError && !rows.length && <p className="dw-empty">{admin?'暂未收到员工反馈。':'你还没有提交反馈。'}</p>}
    {rows.map(entry=><FeedbackRecord key={entry.id+entry.status+entry.reply} entry={entry} admin={admin}
      onSave={updated=>{setRows(list=>list.map(item=>item.id===updated.id?updated:item));setNotice('处理结果已保存，员工可以查看回复。');}}/>)}
    {cursor && <button className="dw-button" disabled={loading} onClick={()=>read(cursor)}>加载更多反馈</button>}
  </div>;
}
