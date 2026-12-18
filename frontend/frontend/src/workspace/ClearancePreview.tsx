import React, {useEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {ApiError, coreRequest} from '../api/core';
import {operationReceiptUploadsEnabled, operationUploadFilename} from '../api/operations';
import {csrfValue} from '../api/http.js';
import type {Application} from './catalog';

const clearanceApp = 'p3-anf-hco-clearance-config';
const clearanceBrands = new Set(['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef']);
const fileLimit = 20 * 1024 * 1024;
const snapshotLimit = 2 * 1024 * 1024;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const shaPattern = /^[a-f0-9]{64}$/;
type Mode = 'new' | 'merge' | 'rebuild';
type Original = {file_id:string; sha256:string; size:number; brand_id:string; module_id:string; application_id:string};
type Grant = {file_id:string; authorization_id:string; expires_at:string};
type Preview = {brand_id:string; application_id:string; mode:Mode; gender:string; writes_performed:number;
  source:string; channel:string; target_category:string; member_count:number; members_sha256:string;
  reconciliation?:{base:number;supplement_added:number;supplement_duplicate:number;excluded:number;exclusion_unknown:number;unknown_codes:string[]};
  excluded_rows?:{source_row:number;code:string;reason:string}[];
  categories?:{id:string;name:string;member_count:number}[];
  duplicates?:number;
  batches:string[][]; preview_sha256:string; isolated_task_available?:boolean; file?:{file_id:string; sha256:string};};

type Receipt = {task_id:string; revision:number; preview_sha256:string; application_id:string; brand_id:string;
  state:'FROZEN'|'SIMULATED'|'SIMULATED_ROLLBACK'; synthetic:boolean; writes_performed:number; receipt_sha256?:string};

export function canPreviewClearance(brand:string, app:Application) {
  return app.active && clearanceBrands.has(brand) && app.module_id==='P3' && app.application_id===clearanceApp
    && app.actions.includes('view');
}

export default function ClearancePreview({brand, app, employee}:{brand:string;app:Application;employee?:string}) {
  const storageKey = employee ? 'clearance-isolation:'+employee+':'+brand : '';
  const storageRead = (kind:string) => {
    try { return storageKey ? sessionStorage.getItem(storageKey+':'+kind) || '' : ''; }
    catch { return ''; }
  };
  const storageSave = (kind:string, value:string) => {
    try {
      if (storageKey && value) sessionStorage.setItem(storageKey+':'+kind,value);
      else if (storageKey) sessionStorage.removeItem(storageKey+':'+kind);
    } catch { /* The original operation ID remains visible on this page. */ }
  };
  const canReadOriginal = ['file.upload','file.metadata.read','file.download'].every(action=>app.actions.includes(action));
  const [mode,setMode] = useState<Mode>('new');
  const [gender,setGender] = useState('男');
  const [day,setDay] = useState('');
  const [file,setFile] = useState<File>();
  const [members,setMembers] = useState('');
  const [supplements,setSupplements] = useState('');
  const [exclusions,setExclusions] = useState('');
  const [busy,setBusy] = useState(false);
  const [lock,setLock] = useState(()=>storageRead('upload'));
  const [error,setError] = useState('');
  const [result,setResult] = useState<Preview>();
  const [taskId,setTaskId] = useState(()=>{
    const saved = storageRead('task');
    return /^[A-Za-z0-9_-]{1,128}$/.test(saved) ? saved : '';
  });
  const [recovered,setRecovered] = useState<Receipt>();
  const [receipt,setReceipt] = useState<Receipt>();
  const [taskUnknown,setTaskUnknown] = useState(false);
  const previewInput = useRef<Record<string,unknown> | undefined>(undefined);
  const active = useRef<AbortController | undefined>(undefined);
  const uploaded = useRef<{file:File; original:Original} | undefined>(undefined);
  useEffect(()=>()=>active.current?.abort(),[]);

  function clearResult() {
    setResult(undefined);
    setError('');
    previewInput.current = undefined;
  }

  async function grantOriginal(fileId:string, signal:AbortSignal) {
    const operationId = crypto.randomUUID();
    const grant = await coreRequest<Grant>('/files/'+encodeURIComponent(fileId)+'/access-authorizations',{
      method:'POST',body:{brand_id:brand,operation:'DOWNLOAD',reason:'清仓配置预览'},
      signal,operationId,idempotencyKey:operationId,
    });
    if (grant.file_id!==fileId || !idPattern.test(grant.authorization_id)
        || !Number.isFinite(Date.parse(grant.expires_at)) || Date.parse(grant.expires_at)<=Date.now()) {
      throw Error('文件授权无法核验。');
    }
    return grant.authorization_id;
  }

  async function preview(event:React.FormEvent) {
    event.preventDefault();
    if (busy || lock || !day || !canPreviewClearance(brand,app)) return;
    if (mode !== 'merge' && (!file || !canReadOriginal)) return;
    clearResult();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    const signal = controller.signal;
    const observed_at = new Date().toISOString();
    let operationId = '';
    try {
      const common = {mode,gender,category_date:day};
      let body:Record<string,unknown>;
      let original:Original|undefined;
      if (mode === 'merge') {
        if (new Blob([members]).size > snapshotLimit) throw Error('来源数据超过预览容量。');
        let categories:unknown;
        try {categories = JSON.parse(members);}
        catch {throw Error('请核对来源分类快照格式。');}
        if (!Array.isArray(categories)) throw Error('来源分类快照应为列表。');
        body = {...common,snapshot:{brand_id:brand,observed_at,categories}};
      } else {
        if (!file || file.size < 1 || file.size > fileLimit || !/\.xlsx$/i.test(file.name)) {
          throw Error('请选择 20 MiB 以内的 .xlsx 原表。');
        }
        if (uploaded.current?.file === file) original = uploaded.current.original;
        if (!original) {
          const form = new FormData();
          form.append('brand_id',brand);
          form.append('module_id','P3');
          form.append('application_id',clearanceApp);
          if (operationReceiptUploadsEnabled()) form.append('file',file,operationUploadFilename(file.name));
          else form.append('file',file);
          operationId = crypto.randomUUID();
          storageSave('upload',operationId);
          original = await coreRequest<Original>('/files',{method:'POST',body:form,signal,operationId,
            idempotencyKey:operationId});
          if (!original || !idPattern.test(original.file_id) || !shaPattern.test(original.sha256)
              || original.brand_id!==brand || original.module_id!=='P3' || original.application_id!==clearanceApp
              || original.size!==file.size) throw new ApiError(200,'INVALID_RESPONSE','','UNKNOWN');
          uploaded.current = {file,original};
          storageSave('upload','');
          operationId = '';
        }
        const authorizationId = await grantOriginal(original.file_id,signal);
        body = {...common,observed_at,file:{file_id:original.file_id,sha256:original.sha256,
          authorization_id:authorizationId},supplements:supplements.trim().split(/\s+/).filter(Boolean),
          exclusions:exclusions.trim().split(/\s+/).filter(Boolean)};
      }
      const response = await fetch('/api/p3/v1/brands/'+encodeURIComponent(brand)+'/anf-hco-clearance-previews',
        {method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal,
          headers:{'Content-Type':'application/json','X-CSRF-Token':csrfValue()},body:JSON.stringify(body)});
      if ([401,403].includes(response.status)) throw Error('当前员工没有该品牌的配置预览或文件读取权限。');
      if (response.status===409) throw Error('来源或目标分类需要重新核对。');
      if (!response.ok) throw Error(response.status>=500?'配置预览暂不可用。':'请核对清单与输入范围。');
      const value:Preview = await response.json();
      if (value.brand_id!==brand || value.application_id!==clearanceApp || value.mode!==mode || value.gender!==gender
          || value.writes_performed!==0 || value.source!==(original?'CORE_FILE':'SUPPLIED_SNAPSHOT')
          || !shaPattern.test(value.members_sha256) || !shaPattern.test(value.preview_sha256)
          || typeof value.target_category!=='string' || !Array.isArray(value.batches)
          || !value.batches.every(batch=>Array.isArray(batch) && batch.every(code=>typeof code==='string'))
          || value.member_count!==value.batches.reduce((total,batch)=>total+batch.length,0)
          || (original && (value.file?.file_id!==original.file_id || value.file.sha256!==original.sha256))) {
        throw Error('预览回执和当前范围不一致。');
      }
      if (!signal.aborted) {
        previewInput.current = body;
        setResult(value);
      }
    } catch (e) {
      if (!signal.aborted) {
        if (operationId && e instanceof ApiError && e.outcome==='UNKNOWN') {
          setLock(operationId);
          storageSave('upload',operationId);
        } else if (operationId) {
          storageSave('upload','');
        }
        setError(e instanceof Error ? e.message : '配置预览失败。');
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  async function isolated(operation:'freeze'|'read'|'simulate'|'rollback') {
    if (!result?.isolated_task_available || busy || !app.actions.includes('execute')) return;
    if (taskUnknown && operation !== 'read') return;
    const id = taskId || crypto.randomUUID();
    setTaskId(id);
    const controller = new AbortController();
    active.current = controller;
    const signal = controller.signal;
    setBusy(true);
    setError('');
    let dispatched = false;
    try {
      const envelope = {operation,task_id:id};
      const frozen = {preview_sha256:result.preview_sha256};
      let input = previewInput.current;
      if (operation==='freeze' && result.file) {
        const authorizationId = await grantOriginal(result.file.file_id,signal);
        input = {...input,file:{...result.file,authorization_id:authorizationId}};
      }
      const body = operation==='freeze' ? {...envelope,...frozen,preview:input}
        : operation==='read' ? envelope : {...envelope,...frozen,expected_revision:receipt?.revision};
      storageSave('task',id);
      dispatched = true;
      const response = await fetch('/api/p3/v1/brands/'+encodeURIComponent(brand)+'/anf-hco-clearance-isolated-tasks',
        {method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal,
          headers:{'Content-Type':'application/json','X-CSRF-Token':csrfValue()},body:JSON.stringify(body)});
      if ([401,403].includes(response.status)) throw new ApiError(response.status,'PERMISSION_DENIED');
      if (!response.ok) throw Error(response.status===409?'任务状态或确认版本已变化，请读回原任务。':'无法确认隔离任务回执，请读回原任务。');
      const value:Receipt = await response.json();
      if (value.task_id!==id || value.brand_id!==brand || value.application_id!==clearanceApp
          || value.preview_sha256!==result.preview_sha256 || value.synthetic!==true || value.writes_performed!==0
          || !['FROZEN','SIMULATED','SIMULATED_ROLLBACK'].includes(value.state)
          || !Number.isSafeInteger(value.revision) || value.revision<1
          || (value.state!=='FROZEN'&&!shaPattern.test(value.receipt_sha256??''))) {
        throw Error('隔离任务回执与当前范围不一致。');
      }
      if (!signal.aborted) {
        setReceipt(value);
        setTaskUnknown(false);
      }
    } catch (e) {
      if (!signal.aborted) {
        if (operation==='freeze' && (!dispatched || e instanceof ApiError)) {
          setTaskId('');
          storageSave('task','');
        }
        if (dispatched && !(e instanceof ApiError)) setTaskUnknown(true);
        setError(e instanceof Error ? e.message : '隔离任务处理失败。');
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  async function readRecoveredTask() {
    if (!taskId || busy || !app.actions.includes('execute')) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/p3/v1/brands/'+encodeURIComponent(brand)+'/anf-hco-clearance-isolated-tasks',
        {method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal:controller.signal,
          headers:{'Content-Type':'application/json','X-CSRF-Token':csrfValue()},
          body:JSON.stringify({operation:'read',task_id:taskId})});
      if (!response.ok) throw Error('无法读回隔离任务，请核对任务编号和当前权限。');
      const value:Receipt = await response.json();
      if (value.task_id!==taskId || value.brand_id!==brand || value.application_id!==clearanceApp
          || value.synthetic!==true || value.writes_performed!==0 || !shaPattern.test(value.preview_sha256)
          || !['FROZEN','SIMULATED','SIMULATED_ROLLBACK'].includes(value.state)
          || !Number.isSafeInteger(value.revision) || value.revision<1
          || (value.state!=='FROZEN'&&!shaPattern.test(value.receipt_sha256??''))) {
        throw Error('隔离任务回执与当前范围不一致。');
      }
      if (!controller.signal.aborted) setRecovered(value);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '无法读回隔离任务。');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <section className="dw-surface dw-config-preview" aria-label="清仓配置预览">
    <h2>清仓配置预览</h2>
    {!result && taskId && <section aria-label="恢复隔离任务">
      <p>发现此前的隔离任务 {taskId}。请先读回状态。</p>
      {app.actions.includes('execute')
        ? <button className="dw-button" type="button" disabled={busy} onClick={()=>void readRecoveredTask()}>读回原任务</button>
        : <p>当前账号缺少隔离任务执行权限，请先核对授权。</p>}
      {recovered && <>
        <p role="status">隔离任务状态 {recovered.state} · 版本 {recovered.revision} · 未写入 Pioneer。</p>
        <button className="dw-button" type="button" disabled={busy} onClick={()=>{
          setTaskId('');
          setRecovered(undefined);
          storageSave('task','');
        }}>开始新的预览</button>
      </>}
    </section>}
    <form onSubmit={preview}>
      <fieldset disabled={busy || Boolean(lock) || Boolean(taskId)}>
        <label>配置类型
          <select value={mode} onChange={event=>{setMode(event.target.value as Mode);clearResult();}}>
            <option value="new">本期新增配置</option>
            <option value="merge">合并分类</option>
            <option value="rebuild">重建基线</option>
          </select>
        </label>
        <label>性别<select value={gender} onChange={event=>{setGender(event.target.value);clearResult();}}>
          <option>男</option><option>女</option>
        </select></label>
        <label>分类日期<input type="date" value={day} onChange={event=>{setDay(event.target.value);clearResult();}} required/></label>
        {mode==='merge'
          ? <label>来源分类快照<textarea value={members} onChange={event=>{setMembers(event.target.value);clearResult();}}
              required rows={3} /></label>
          : <>
            {!canReadOriginal && <p role="status">当前应用缺少原表上传或读回权限。</p>}
            <label>价格原表<input type="file" accept=".xlsx" disabled={!canReadOriginal}
              onChange={event=>{setFile(event.target.files?.[0]);clearResult();}} /></label>
            <label>补品清单<textarea value={supplements} onChange={event=>{setSupplements(event.target.value);clearResult();}} rows={2}/></label>
            <label>剔除清单<textarea value={exclusions} onChange={event=>{setExclusions(event.target.value);clearResult();}} rows={2}/></label>
          </>}
        <button className="dw-button" type="submit" disabled={mode==='merge'?!members.trim():!file || !canReadOriginal}>
          {busy?'正在预览…':'生成配置预览'}
        </button>
      </fieldset>
    </form>
    {busy && <p role="status">正在核对本次配置范围。</p>}
    {error && <p role="alert">{error}</p>}
    {lock && <p>上传结果待核实。操作编号 {lock}。
      {operationReceiptUploadsEnabled() && <Link to="/operations">前往我的操作查看回执</Link>}
    </p>}
    {result && <section aria-label="清仓配置预览结果">
      <h3>预览完成</h3>
      <p>店铺 {result.channel} · {result.target_category} · {result.member_count} 件 · {result.batches.length} 批</p>
      {result.reconciliation && <p>候选 {result.reconciliation.base} 件 · 补入 {result.reconciliation.supplement_added} 件
        · 重复补品 {result.reconciliation.supplement_duplicate} 件 · 剔除 {result.reconciliation.excluded} 件
        · 未命中剔除 {result.reconciliation.exclusion_unknown} 件</p>}
      {result.reconciliation?.unknown_codes?.length ? <details>
        <summary>未命中的剔除清单</summary>
        <textarea aria-label="未命中剔除商品编码" readOnly value={result.reconciliation.unknown_codes.join('\n')} rows={3}/>
      </details> : null}
      {result.excluded_rows?.length ? <details>
        <summary>不符合清仓规则 · {result.excluded_rows.length} 行</summary>
        <textarea aria-label="不符合清仓规则的行与原因" readOnly rows={4}
          value={result.excluded_rows.map(row=>[row.source_row,row.code,row.reason].join(' · ')).join('\n')}/>
      </details> : null}
      {result.categories && <details>
        <summary>合并来源 · {result.categories.length} 个分类 · 去重 {result.duplicates} 件</summary>
        <ul>{result.categories.map(category=><li key={category.id}>{category.name} · {category.member_count} 件</li>)}</ul>
      </details>}
      <p>成员摘要 {result.members_sha256}</p>
      {result.batches.map((batch,index)=><details key={index}>
        <summary>第 {index+1} 批 · {batch.length} 件</summary>
        <textarea aria-label={'第 '+(index+1)+' 批商品编码'} readOnly value={batch.join('\n')} rows={4}/>
      </details>)}
      {result.isolated_task_available && app.actions.includes('execute') && <section aria-label="隔离任务验证">
        <p>隔离执行只验证任务和回执，不写入 Pioneer。</p>
        {taskId && <p>隔离任务编号 {taskId}</p>}
        {receipt && <p role="status">{receipt.state==='FROZEN'?'清单已冻结':
          receipt.state==='SIMULATED'?'模拟执行已回传':'模拟回滚已回传'} · 版本 {receipt.revision}</p>}
        {!receipt && !taskUnknown && <button className="dw-button" type="button" disabled={busy}
          onClick={()=>void isolated('freeze')}>确认并冻结隔离任务</button>}
        {receipt?.state==='FROZEN' && <button className="dw-button" type="button" disabled={busy || taskUnknown}
          onClick={()=>void isolated('simulate')}>执行隔离验证</button>}
        {receipt?.state==='SIMULATED' && <button className="dw-button" type="button" disabled={busy || taskUnknown}
          onClick={()=>void isolated('rollback')}>核对隔离回滚</button>}
        {taskId && <button className="dw-button" type="button" disabled={busy}
          onClick={()=>void isolated('read')}>读回原任务</button>}
      </section>}
    </section>}
  </section>;
}
