import React, {useLayoutEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {ApiError, coreRequest} from '../api/core';
import {confirmOperation, getOperation, operationReceiptUploadsEnabled, operationUploadFilename} from '../api/operations';
import {csrfValue} from '../api/http.js';
import {chromeDevices, type ReviewComputer} from '../api/anfReviewStart';
import type {Application} from './catalog';

const clearanceApp = 'p3-anf-hco-clearance-config';
const clearanceBrands = new Set(['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef']);
const fileLimit = 20 * 1024 * 1024;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const shaPattern = /^[a-f0-9]{64}$/;
type Mode = 'new' | 'merge' | 'rebuild';
type Original = {file_id:string; sha256:string; size:number; brand_id:string; module_id:string; application_id:string};
type Grant = {file_id:string; authorization_id:string; expires_at:string};
type ExecutionScope = {shop_id:string; resource_id:string; resource_generation:number};
type SourceCollection = {collection_id:string; employee_id:string; brand_id:string; shop_id:string; resource_id:string;
  resource_generation:number; gender:string; category_date:string; expires_at:string; state:'READY'|'RUNNING'|'COMPLETED'};
const validExecutionScope = (value:ExecutionScope|undefined) => value===undefined ||
  Boolean(value && typeof value.shop_id==='string' && idPattern.test(value.shop_id)
    && typeof value.resource_id==='string' && idPattern.test(value.resource_id)
    && Number.isSafeInteger(value.resource_generation) && value.resource_generation>0);
type Preview = {brand_id:string; application_id:string; mode:Mode; gender:string; writes_performed:number;
  source:string; channel:string; target_category:string; member_count:number; members_sha256:string;
  reconciliation?:{base:number;supplement_added:number;supplement_duplicate:number;excluded:number;exclusion_unknown:number;unknown_codes:string[]};
  excluded_rows?:{source_row:number;code:string;reason:string}[];
  categories?:{id:string;name:string;member_count:number}[];
  duplicates?:number;
  batches:string[][]; preview_sha256:string; isolated_task_available?:boolean; execution_task_available?:boolean;
  file?:{file_id:string; sha256:string}; collection?:{collection_id:string; execution_scope:ExecutionScope};};

type Receipt = {task_id:string; revision:number; preview_sha256:string; application_id:string; brand_id:string;
  state:'FROZEN'|'SIMULATED'|'SIMULATED_ROLLBACK'; synthetic:boolean; writes_performed:number; receipt_sha256?:string;
  execution_scope?:ExecutionScope};
const validTaskMode = (value:Receipt) => value.synthetic === true ||
  (value.synthetic === false && value.state === 'FROZEN' && Boolean(value.execution_scope));
type ExecutionReceipt = {execution_id:string;task_id:string;source_application:string;dispatch_state:string;revision:number;
  result_ref?:string;sync?:string;lease_expired?:boolean};
const executionStates:Record<string,string> = {QUEUED:'等待插件领取',CLAIMED:'插件已领取',RUNNING:'执行中',
  WAITING_FOR_USER:'等待人工确认',AUTH_EXPIRED:'授权已过期',UPLOAD_PENDING:'等待回传',VALIDATING:'核对结果',
  EXECUTION_COMPLETED:'执行完成',OUTCOME_UNKNOWN:'结果待核对',FAILED:'执行失败',EXPIRED:'已过期',
  CANCELLED:'已取消',CANCEL_REQUESTED:'等待取消',CLEANUP_PENDING:'等待核对执行现场'};
function validExecution(value:ExecutionReceipt|undefined, task:string) {
  return Boolean(value && value.task_id===task && value.source_application==='ops-p3-config' &&
    idPattern.test(value.execution_id) && Object.hasOwn(executionStates,value.dispatch_state) &&
    (value.lease_expired===undefined || typeof value.lease_expired==='boolean') &&
    !(value.lease_expired && ['QUEUED','EXECUTION_COMPLETED','FAILED','EXPIRED','CANCELLED','OUTCOME_UNKNOWN'].includes(value.dispatch_state)) &&
    Number.isSafeInteger(value.revision) && value.revision>0);
}

function requestPlugin(type:string,resultType:string,body:Record<string,string>,signal:AbortSignal) {
  signal.throwIfAborted();
  const requestId=crypto.randomUUID().replaceAll('-','');
  return new Promise<string>((resolve,reject)=>{
    let timer:number;
    const cleanup=()=>{window.removeEventListener('message',receive);signal.removeEventListener('abort',abort);window.clearTimeout(timer);};
    const abort=()=>{cleanup();reject(Error('已停止连接，请核对原任务。'));};
    const receive=(event:MessageEvent)=>{
      const data=event.data;
      if(event.source!==window || event.origin!==window.location.origin || data?.type!==resultType ||
          data.requestId!==requestId || !['unavailable','unknown','completed','recovered'].includes(data.state)) return;
      cleanup();resolve(data.state);
    };
    window.addEventListener('message',receive);
    signal.addEventListener('abort',abort,{once:true});
    timer=window.setTimeout(()=>{cleanup();reject(Error('插件未确认连接，请先核对原任务状态。'));},15000);
    window.postMessage({type,requestId,...body},window.location.origin);
  });
}

export function canPreviewClearance(brand:string, app:Application) {
  return app.active && clearanceBrands.has(brand) && app.module_id==='P3' && app.application_id===clearanceApp
    && app.actions.includes('view');
}

export default function ClearancePreview({brand, app, employee, suspended=false}:{brand:string;app:Application;employee?:string;suspended?:boolean}) {
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  const storageKey = employee ? 'clearance-isolation:'+employee+':'+brand : '';
  const storageRead = (kind:string) => {
    try {
      if (!storageKey) return '';
      const shared = localStorage.getItem(storageKey+':'+kind) || '';
      const legacy = sessionStorage.getItem(storageKey+':'+kind) || '';
      if (shared && legacy && shared !== legacy) return null;
      return shared || legacy;
    } catch { return null; }
  };
  const storageSave = (kind:string, value:string) => {
    try {
      if (storageKey && value) localStorage.setItem(storageKey+':'+kind,value);
      else if (storageKey) {
        localStorage.removeItem(storageKey+':'+kind);
        sessionStorage.removeItem(storageKey+':'+kind);
      }
      else return false;
      return value ? localStorage.getItem(storageKey+':'+kind) === value : true;
    } catch { return false; }
  };
  async function withScopeLock(action:()=>Promise<void>) {
    if (!storageKey || !navigator.locks) {
      setError('无法保护跨标签操作，请使用支持跨标签锁的浏览器。');
      return;
    }
    try {
      await navigator.locks.request(storageKey, {mode:'exclusive',ifAvailable:true}, async held => {
        if (!held) { setError('另一个页面正在处理此品牌的配置，请先核对原页面。'); return; }
        if (suspendedRef.current) return;
        await action();
      });
    } catch {
      setError('无法保护跨标签操作，请保留原操作记录并重新核对。');
    }
  }
  const canReadOriginal = ['file.upload','file.metadata.read','file.download'].every(action=>app.actions.includes(action));
  const [mode,setMode] = useState<Mode>('new');
  const [gender,setGender] = useState('男');
  const [day,setDay] = useState('');
  const [file,setFile] = useState<File>();
  const [sourceId,setSourceId] = useState(()=>storageRead('source') || '');
  const [sourceCollection,setSourceCollection] = useState<SourceCollection>();
  const [supplements,setSupplements] = useState('');
  const [exclusions,setExclusions] = useState('');
  const [busy,setBusy] = useState(false);
  const [lock,setLock] = useState(()=>storageRead('upload') || '');
  const [recoveredOriginal,setRecoveredOriginal] = useState<Original>();
  const [error,setError] = useState('');
  const [result,setResult] = useState<Preview>();
  const [taskId,setTaskId] = useState(()=>{
    const saved = storageRead('task');
    return saved && /^[A-Za-z0-9_-]{1,128}$/.test(saved) ? saved : '';
  });
  const [recovered,setRecovered] = useState<Receipt>();
  const [receipt,setReceipt] = useState<Receipt>();
  const [taskUnknown,setTaskUnknown] = useState(false);
  const [bindingPending,setBindingPending] = useState(()=>storageRead('binding')!=='' || storageRead('binding')===null);
  const [bindingState,setBindingState] = useState('');
  const [executionEnabled,setExecutionEnabled] = useState(false);
  const [execution,setExecution] = useState<ExecutionReceipt>();
  const [pluginMessage,setPluginMessage] = useState('');
  const [sourceMessage,setSourceMessage] = useState('');
  const [executionPending,setExecutionPending] = useState(()=>storageRead('execution')!=='');
  const [rollback,setRollback] = useState<ExecutionReceipt>();
  const [rollbackEnabled,setRollbackEnabled] = useState(false);
  const [rollbackPending,setRollbackPending] = useState(()=>storageRead('rollback')!=='');
  const [previousTasks,setPreviousTasks] = useState<string[]>(()=>{
    try {
      const raw=storageRead('history');
      if (!raw) return [];
      const values:unknown=JSON.parse(raw);
      return Array.isArray(values) && values.every(value=>typeof value==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)) ? values : [];
    } catch { return []; }
  });
  const [computers,setComputers] = useState<ReviewComputer[]>();
  const [selectedDevice,setSelectedDevice] = useState('');
  const shopId = brand==='e4df136a99874a164cf5910e8f8921c9' ? 'ANF0S01' : 'HCO0S01';
  const previewInput = useRef<Record<string,unknown> | undefined>(undefined);
  const active = useRef<AbortController | undefined>(undefined);
  const running = useRef(false);
  const uploaded = useRef<{file:File; original:Original} | undefined>(undefined);
  useLayoutEffect(()=>()=>active.current?.abort(),[]);
  useLayoutEffect(()=>{
    if (!suspended) return;
    active.current?.abort();
    const upload = storageRead('upload');
    const task = storageRead('task');
    if (upload) { setLock(upload); setRecoveredOriginal(undefined); uploaded.current=undefined; }
    if (task) { setTaskId(task); setTaskUnknown(true); }
  },[suspended]);

  function clearResult(resetSource=true) {
    setResult(undefined);
    setError('');
    if (resetSource) {
      setComputers(undefined);
      setSelectedDevice('');
      setSourceCollection(undefined);
    }
    previewInput.current = undefined;
  }

  async function loadComputers() {
    if (!employee || suspendedRef.current || busy || running.current) return;
    running.current = true;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    try {
      const items = await chromeDevices(employee,controller.signal);
      if (!controller.signal.aborted) { setComputers(items); setSelectedDevice(items.length===1 ? items[0].resource_id : ''); }
    } catch {
      if (!controller.signal.aborted) setError('无法核对本人登记的浏览器，请检查插件连接后重试。');
    } finally { running.current = false; setBusy(false); }
  }

  function verifySource(value:SourceCollection, id?:string) {
    const expectedShop = brand==='e4df136a99874a164cf5910e8f8921c9' ? 'ANF0S01' : 'HCO0S01';
    if (!employee || !value || typeof value.collection_id!=='string' || !idPattern.test(value.collection_id) || (id && value.collection_id!==id) ||
        value.employee_id!==employee || value.brand_id!==brand || value.shop_id!==expectedShop ||
        value.gender!==gender || value.category_date!==day || typeof value.resource_id!=='string' || !idPattern.test(value.resource_id) ||
        !Number.isSafeInteger(value.resource_generation) || value.resource_generation<1 ||
        !['READY','RUNNING','COMPLETED'].includes(value.state) ||
        !Number.isFinite(Date.parse(value.expires_at)) || Date.parse(value.expires_at)<=Date.now()) {
      throw Error('采集记录已过期或与当前员工、店铺、日期不一致，请重新采集。');
    }
    return value;
  }

  async function createSource() {
    await withScopeLock(async()=>{
      if (!employee || !day || !selectedDevice || busy || running.current || suspendedRef.current) return;
      const selected=computers?.find(item=>item.resource_id===selectedDevice && Date.parse(item.expires_at)>Date.now());
      if (!selected) { setError('浏览器登记已失效，请重新读取本人浏览器。'); return; }
      running.current=true; setBusy(true); setError('');
      const controller=new AbortController(); active.current=controller;
      try {
        const value=verifySource(await coreRequest<SourceCollection>('/me/clearance-source-collections',{
          method:'POST',signal:controller.signal,body:{brand_id:brand,shop_id:brand==='e4df136a99874a164cf5910e8f8921c9'?'ANF0S01':'HCO0S01',
            resource_id:selected.resource_id,resource_generation:selected.resource_generation,gender,category_date:day}}));
        if (value.resource_id!==selected.resource_id || value.resource_generation!==selected.resource_generation || value.state!=='READY')
          throw Error('采集记录与所选电脑不一致。');
        setSourceId(value.collection_id); setSourceCollection(value);
        if (!storageSave('source',value.collection_id)) setError('无法保存采集编号，请记录页面上的编号以便读回。');
      } catch (e) { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '无法创建来源采集。'); }
      finally { running.current=false; setBusy(false); }
    });
  }

  async function readSource() {
    if (!sourceId || !idPattern.test(sourceId) || busy || running.current || suspendedRef.current) return;
    running.current=true; setBusy(true); setError('');
    const controller=new AbortController(); active.current=controller;
    try {
      const value=verifySource(await coreRequest<SourceCollection>(
        '/me/clearance-source-collections/'+encodeURIComponent(sourceId)+'?brand_id='+encodeURIComponent(brand),
        {signal:controller.signal}),sourceId);
      setSourceCollection(value); storageSave('source',value.collection_id);
    } catch (e) { if (!controller.signal.aborted) {setSourceCollection(undefined); setError(e instanceof Error ? e.message : '无法读回来源采集。');} }
    finally { running.current=false; setBusy(false); }
  }

  async function connectSource() {
    await withScopeLock(async()=>{
      if(!sourceCollection || sourceCollection.state!=='READY' || busy || running.current || suspendedRef.current)return;
      running.current=true;setBusy(true);setSourceMessage('');
      const controller=new AbortController();active.current=controller;
      try {
        const state=await requestPlugin('OPS_CLEARANCE_SOURCE_V1','OPS_CLEARANCE_SOURCE_RESULT_V1',
          {brand_id:brand,collection_id:sourceCollection.collection_id},controller.signal);
        if(!controller.signal.aborted)setSourceMessage(state==='unavailable'?'插件当前无法采集，请核对插件和当前店铺。':
          state==='completed'?'插件已回传，请读回采集状态。':'采集结果待核对，请先读回原采集状态。');
      } catch(error) {if(!controller.signal.aborted)setSourceMessage(error instanceof Error?error.message:'采集结果待核对。');}
      finally {running.current=false;setBusy(false);}
    });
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

  async function recoverUpload() {
    if (suspendedRef.current || !employee || !lock || busy || running.current || !operationReceiptUploadsEnabled()) return;
    running.current = true;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    try {
      const receipt = await getOperation(employee, lock, controller.signal);
      controller.signal.throwIfAborted();
      if (receipt.operation_type !== 'file.upload') throw Error('操作回执与原表上传不一致。');
      if (receipt.state === 'NOT_APPLIED') {
        storageSave('upload','');
        setLock('');
        setError('原上传已确认未生效，可重新选择文件。');
        return;
      }
      if (receipt.state !== 'COMMITTED') throw Error('上传仍在核实中，请稍后读回原回执。');
      const ref = receipt.result_ref;
      if (!ref || ref.type !== 'file' || !idPattern.test(ref.id) || ref.brand_id !== brand
          || ref.module_id !== 'P3' || ref.application_id !== clearanceApp) {
        throw Error('上传回执与当前范围不一致。');
      }
      const original = await coreRequest<Original & {original_name:string}>(
        '/files/'+encodeURIComponent(ref.id)+'/metadata?brand_id='+encodeURIComponent(brand),
        {signal:controller.signal});
      controller.signal.throwIfAborted();
      if (original.file_id !== ref.id || original.brand_id !== brand || original.module_id !== 'P3'
          || original.application_id !== clearanceApp || !shaPattern.test(original.sha256)
          || !Number.isSafeInteger(original.size) || original.size < 1 || original.size > fileLimit
          || typeof original.original_name !== 'string' || !/\.xlsx$/i.test(original.original_name)) {
        throw Error('原表记录与上传回执不一致。');
      }
      await confirmOperation(employee, lock, 'OBJECT_VERIFIED', controller.signal);
      controller.signal.throwIfAborted();
      if (!controller.signal.aborted) {
        setRecoveredOriginal(original);
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '无法核对原上传回执。');
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  async function preview(event:React.FormEvent) {
    event.preventDefault();
    if (suspendedRef.current) return;
    if (mode === 'merge') { await previewLocked(); return; }
    await withScopeLock(previewLocked);
  }

  async function previewLocked() {
    if (suspendedRef.current) return;
    const savedUpload = storageRead('upload');
    if (suspendedRef.current) return;
    const savedTask = storageRead('task');
    if (savedUpload === null || savedTask === null) { setError('无法读取原操作记录或发现编号冲突，请保留原记录并先核对。'); return; }
    if (savedUpload && recoveredOriginal && savedUpload !== lock) {
      setRecoveredOriginal(undefined);
      setLock(savedUpload);
      setError('原上传记录已变化，请重新核对当前操作。');
      return;
    }
    if (savedUpload && !recoveredOriginal) { setLock(savedUpload); return; }
    if (savedTask) { setTaskId(savedTask); return; }
    if (busy || running.current || (lock && !recoveredOriginal) || !day || !canPreviewClearance(brand,app)) return;
    if (mode !== 'merge' && ((!file && !recoveredOriginal) || !canReadOriginal)) return;
    if (mode === 'merge' && (!sourceCollection || sourceCollection.state!=='COMPLETED')) return;
    running.current = true;
    clearResult(false);
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    const signal = controller.signal;
    const observed_at = new Date().toISOString();
    let operationId = '';
    let uploadCommitted = false;
    try {
      const common = {mode,gender,category_date:day};
      let body:Record<string,unknown>;
      let original:Original|undefined;
      if (mode === 'merge') {
        verifySource(sourceCollection!);
        body = {...common,source_collection_id:sourceCollection!.collection_id};
      } else {
        if (!recoveredOriginal && (!file || file.size < 1 || file.size > fileLimit || !/\.xlsx$/i.test(file.name))) {
          throw Error('请选择 20 MiB 以内的 .xlsx 原表。');
        }
        original = recoveredOriginal;
        if (file && uploaded.current?.file === file) original = uploaded.current.original;
        if (!original) {
          if (!file) throw Error('请选择价格原表。');
          const form = new FormData();
          form.append('brand_id',brand);
          form.append('module_id','P3');
          form.append('application_id',clearanceApp);
          if (operationReceiptUploadsEnabled()) form.append('file',file,operationUploadFilename(file.name));
          else form.append('file',file);
          operationId = crypto.randomUUID();
          if (!storageSave('upload',operationId)) {
            operationId = '';
            throw Error('无法保存上传操作编号，请恢复浏览器会话存储后重试。');
          }
          original = await coreRequest<Original>('/files',{method:'POST',body:form,signal,operationId,
            idempotencyKey:operationId});
          signal.throwIfAborted();
          if (!original || !idPattern.test(original.file_id) || !shaPattern.test(original.sha256)
              || original.brand_id!==brand || original.module_id!=='P3' || original.application_id!==clearanceApp
              || original.size!==file.size) throw new ApiError(200,'INVALID_RESPONSE','','UNKNOWN');
          uploaded.current = {file,original};
          uploadCommitted = true;
          if (operationReceiptUploadsEnabled()) {
            if (!employee) throw Error('无法确认当前员工的上传回执。');
            const receipt = await getOperation(employee, operationId, signal);
            signal.throwIfAborted();
            const ref = receipt.result_ref;
            if (receipt.operation_type !== 'file.upload' || receipt.state !== 'COMMITTED' || !ref
                || ref.type !== 'file' || ref.id !== original.file_id || ref.brand_id !== brand
                || ref.module_id !== 'P3' || ref.application_id !== clearanceApp) {
              throw Error('上传回执与当前原表不一致。');
            }
            await confirmOperation(employee, operationId, 'OBJECT_VERIFIED', signal);
            signal.throwIfAborted();
          }
          storageSave('upload','');
          operationId = '';
        }
        const authorizationId = await grantOriginal(original.file_id,signal);
        signal.throwIfAborted();
        body = {...common,observed_at,file:{file_id:original.file_id,sha256:original.sha256,
          authorization_id:authorizationId},supplements:supplements.trim().split(/\s+/).filter(Boolean),
          exclusions:exclusions.trim().split(/\s+/).filter(Boolean)};
      }
      const response = await fetch('/api/p3/v1/brands/'+encodeURIComponent(brand)+'/anf-hco-clearance-previews',
        {method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal,
          headers:{'Content-Type':'application/json','X-CSRF-Token':csrfValue()},body:JSON.stringify(body)});
      signal.throwIfAborted();
      if ([401,403].includes(response.status)) throw Error('当前员工没有该品牌的配置预览或文件读取权限。');
      if (response.status===409) throw Error('来源或目标分类需要重新核对。');
      if (!response.ok) throw Error(response.status>=500?'配置预览暂不可用。':'请核对清单与输入范围。');
      const value:Preview = await response.json();
      if (value.brand_id!==brand || value.application_id!==clearanceApp || value.mode!==mode || value.gender!==gender
          || value.writes_performed!==0 || value.source!==(original?'CORE_FILE':'CORE_COLLECTION')
          || (mode==='merge' && (value.collection?.collection_id!==sourceCollection?.collection_id
            || value.collection?.execution_scope?.shop_id!==sourceCollection?.shop_id
            || value.collection?.execution_scope?.resource_id!==sourceCollection?.resource_id
            || value.collection?.execution_scope?.resource_generation!==sourceCollection?.resource_generation))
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
        if (recoveredOriginal) {
          storageSave('upload','');
          setLock('');
          setRecoveredOriginal(undefined);
        }
      }
    } catch (e) {
      if (!signal.aborted) {
        if (operationId && (uploadCommitted || e instanceof ApiError && e.outcome==='UNKNOWN')) {
          setLock(operationId);
          storageSave('upload',operationId);
        } else if (operationId) {
          storageSave('upload','');
        }
        setError(e instanceof Error ? e.message : '配置预览失败。');
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  async function isolated(operation:'freeze'|'read'|'simulate'|'rollback', executionScope?:ExecutionScope) {
    await withScopeLock(()=>isolatedLocked(operation,executionScope));
  }

  async function isolatedLocked(operation:'freeze'|'read'|'simulate'|'rollback', executionScope?:ExecutionScope) {
    if (suspendedRef.current) return;
    const savedTask = storageRead('task');
    if (savedTask === null) { setError('无法读取原操作记录或发现编号冲突，请保留原记录并先核对。'); return; }
    if (savedTask && savedTask !== taskId) { setTaskId(savedTask); setResult(undefined); return; }
    const currentReceipt = receipt || recovered;
    const digest = result?.preview_sha256 || currentReceipt?.preview_sha256;
    if ((!result?.isolated_task_available && !result?.execution_task_available && !recovered) ||
        !digest || busy || running.current || !app.actions.includes('execute')) return;
    if (operation === 'freeze' && !result) return;
    if (taskUnknown && operation !== 'read') return;
    running.current = true;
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
      const frozen = {preview_sha256:digest};
      let input = previewInput.current;
      if (operation==='freeze' && result?.file) {
        const authorizationId = await grantOriginal(result.file.file_id,signal);
        signal.throwIfAborted();
        input = {...input,file:{...result.file,authorization_id:authorizationId}};
      }
      const body = operation==='freeze' ? {...envelope,...frozen,preview:input,...(executionScope?{execution_scope:executionScope}:{})}
        : operation==='read' ? envelope : {...envelope,...frozen,expected_revision:currentReceipt?.revision};
      if (!storageSave('task',id)) throw Error('无法保存任务编号，请恢复浏览器会话存储后重试。');
      dispatched = true;
      const response = await fetch('/api/p3/v1/brands/'+encodeURIComponent(brand)+'/anf-hco-clearance-isolated-tasks',
        {method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal,
          headers:{'Content-Type':'application/json','X-CSRF-Token':csrfValue()},body:JSON.stringify(body)});
      signal.throwIfAborted();
      if ([401,403].includes(response.status)) throw new ApiError(response.status,'PERMISSION_DENIED');
      if (!response.ok) throw Error(response.status===409?'任务状态或确认版本已变化，请读回原任务。':'无法确认隔离任务回执，请读回原任务。');
      const value:Receipt = await response.json();
      if (value.task_id!==id || value.brand_id!==brand || value.application_id!==clearanceApp
          || value.preview_sha256!==digest || !validTaskMode(value) || value.writes_performed!==0
          || (operation==='freeze' && value.synthetic===Boolean(result?.execution_task_available))
          || !['FROZEN','SIMULATED','SIMULATED_ROLLBACK'].includes(value.state)
          || !Number.isSafeInteger(value.revision) || value.revision<1
          || !validExecutionScope(value.execution_scope)
          || (operation==='freeze' && executionScope && (value.execution_scope?.shop_id!==executionScope.shop_id
            || value.execution_scope?.resource_id!==executionScope.resource_id
            || value.execution_scope?.resource_generation!==executionScope.resource_generation))
          || (value.state!=='FROZEN'&&!shaPattern.test(value.receipt_sha256??''))) {
        throw Error('隔离任务回执与当前范围不一致。');
      }
      if (!signal.aborted) {
        setReceipt(value);
        if (recovered) setRecovered(value);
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
      running.current = false;
      setBusy(false);
    }
  }

  async function readRecoveredTask() {
    if (suspendedRef.current || !taskId || busy || running.current || !app.actions.includes('execute')) return;
    running.current = true;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/p3/v1/brands/'+encodeURIComponent(brand)+'/anf-hco-clearance-isolated-tasks',
        {method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal:controller.signal,
          headers:{'Content-Type':'application/json','X-CSRF-Token':csrfValue()},
          body:JSON.stringify({operation:'read',task_id:taskId})});
      if (response.status===404) throw Error('未找到原任务或当前账号无权读取，任务编号已保留，请核对后再处理。');
      if (!response.ok) throw Error('无法读回隔离任务，请核对任务编号和当前权限。');
      const value:Receipt = await response.json();
      if (value.task_id!==taskId || value.brand_id!==brand || value.application_id!==clearanceApp
          || !validTaskMode(value) || value.writes_performed!==0 || !shaPattern.test(value.preview_sha256)
          || !['FROZEN','SIMULATED','SIMULATED_ROLLBACK'].includes(value.state)
          || !Number.isSafeInteger(value.revision) || value.revision<1
          || !validExecutionScope(value.execution_scope)
          || (value.state!=='FROZEN'&&!shaPattern.test(value.receipt_sha256??''))) {
        throw Error('隔离任务回执与当前范围不一致。');
      }
      if (!controller.signal.aborted) {
        setRecovered(value);
        setReceipt(value);
        setTaskUnknown(false);
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '无法读回隔离任务。');
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  async function taskBinding(operation:'prepare'|'bind'|'read'|'enqueue'|'rollback') {
    await withScopeLock(async ()=>{
      const current = receipt || recovered;
      if (!current || current.state!=='FROZEN' || !current.execution_scope || !taskId || busy || running.current || suspendedRef.current) return;
      const pending = storageRead('binding');
      if (pending===null || (pending && pending!==taskId+':prepare' && pending!==taskId+':bind')) { setError('任务绑定记录无法核对，请保留原任务并联系管理员。'); return; }
      if (operation==='prepare' && pending) { setError('上次登记结果待核对，请先读取任务绑定状态。'); return; }
      if (operation==='bind' && !((bindingState==='PENDING' && pending===taskId+':prepare') ||
          (bindingState==='EXPIRED' && pending===''))) return;
      if (operation==='enqueue') {
        if (!executionEnabled || execution || bindingState!=='ACTIVE' || pending || storageRead('execution')!=='') return;
        if (!storageSave('execution',taskId)) { setError('无法保存提交记录，请先恢复浏览器存储。'); return; }
        setExecutionPending(true);
      } else if (operation==='rollback') {
        if (!rollbackEnabled || rollback || execution?.dispatch_state!=='EXECUTION_COMPLETED' ||
            !execution.result_ref || pending || storageRead('rollback')!=='') return;
        if (!window.confirm('确认提交回滚？插件将先核对原任务，只处理该任务创建的分类。')) return;
        if (!storageSave('rollback',taskId)) { setError('无法保存回滚请求，请先恢复浏览器存储。'); return; }
        setRollbackPending(true);
      } else if (operation!=='read') {
        if (!storageSave('binding',taskId+':'+operation)) { setError('无法保存操作记录，请先恢复浏览器存储。'); return; }
        setBindingPending(true);
      }
      running.current=true;
      const controller=new AbortController(); active.current=controller;
      setBusy(true); setError('');
      try {
        if (operation==='prepare') {
          const response=await fetch('/api/p3/v1/brands/'+encodeURIComponent(brand)+'/anf-hco-clearance-isolated-tasks',
            {method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal:controller.signal,
              headers:{'Content-Type':'application/json','X-CSRF-Token':csrfValue()},
              body:JSON.stringify({operation:'prepare',task_id:taskId,preview_sha256:current.preview_sha256,expected_revision:current.revision})});
          if (!response.ok) throw Error('任务登记结果待核对，请读取原任务绑定状态。');
          const value=await response.json();
          if (value.task_id!==taskId || value.brand_id!==brand || value.application_id!==clearanceApp ||
              value.preview_sha256!==current.preview_sha256 || !shaPattern.test(value.binding_id??'') ||
              !['PENDING','ACTIVE'].includes(value.binding_state) || !Number.isSafeInteger(value.binding_revision))
            throw Error('任务登记回执无法核验，请读取原任务绑定状态。');
          setBindingState(value.binding_state);
          if (value.binding_state==='ACTIVE' && storageSave('binding','')) setBindingPending(false);
        } else if (operation==='bind') {
          const value=await coreRequest<{binding_id:string;state:string;revision:number}>('/service-task-bindings/'+encodeURIComponent(taskId),
            {method:'PUT',signal:controller.signal,body:{module_id:'P3',brand_id:brand,application_id:clearanceApp}});
          if (!value || value.state!=='ACTIVE' || !shaPattern.test(value.binding_id??'') || !Number.isSafeInteger(value.revision))
            throw Error('任务绑定回执无法核验，请读取原任务绑定状态。');
          setBindingState('ACTIVE');
          if (storageSave('binding','')) setBindingPending(false);
        } else if (operation==='enqueue') {
          const value=await coreRequest<ExecutionReceipt>('/me/clearance-tasks/'+encodeURIComponent(taskId)+'/execution',
            {method:'POST',signal:controller.signal,body:{brand_id:brand}});
          if (!validExecution(value,taskId)) throw Error('提交回执无法核验，请核对原任务状态。');
          setExecution(value);
          if (storageSave('execution','')) setExecutionPending(false);
        } else if (operation==='rollback') {
          const value=await coreRequest<ExecutionReceipt>('/me/clearance-tasks/'+encodeURIComponent(taskId)+'/rollback',
            {method:'POST',signal:controller.signal,body:{brand_id:brand}});
          if (!validExecution(value,taskId)) throw Error('回滚回执无法核验，请核对原任务状态。');
          setRollback(value);
          if (storageSave('rollback','')) setRollbackPending(false);
        } else {
          const value=await coreRequest<{task_id:string;state:string;binding_id?:string;revision?:number;
            execution_enabled?:boolean;execution?:ExecutionReceipt;rollback_enabled?:boolean;rollback?:ExecutionReceipt}>(
            '/me/clearance-tasks/'+encodeURIComponent(taskId)+'/binding?brand_id='+encodeURIComponent(brand),{signal:controller.signal});
          if (!value || value.task_id!==taskId || !['NOT_FOUND','PENDING','ACTIVE','REVOKED','EXPIRED'].includes(value.state) ||
              (value.state!=='NOT_FOUND' && (!shaPattern.test(value.binding_id??'') || !Number.isSafeInteger(value.revision))))
            throw Error('原任务绑定状态无法核验。');
          if (value.execution && !validExecution(value.execution,taskId)) throw Error('原任务执行状态无法核验。');
          if (value.rollback && !validExecution(value.rollback,taskId)) throw Error('原任务回滚状态无法核验。');
          setExecutionEnabled(value.execution_enabled===true);
          setRollbackEnabled(value.rollback_enabled===true);
          if (value.rollback) {
            setRollback(value.rollback);
            if (storageSave('rollback','')) setRollbackPending(false);
          }
          if (value.execution) {
            setExecution(value.execution);
            if (storageSave('execution','')) setExecutionPending(false);
          }
          setBindingState(value.state);
          if (value.state==='ACTIVE' && storageSave('binding','')) setBindingPending(false);
          else {
            if (pending && !storageSave('binding',pending)) throw Error('无法保存绑定状态，请保留原任务并核对浏览器存储。');
            setBindingPending(true);
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '任务绑定结果待核对。');
      } finally { running.current=false; setBusy(false); }
    });
  }

  async function connectPlugin(selected:ExecutionReceipt|undefined=execution) {
    await withScopeLock(async()=>{
      if (!selected || !['QUEUED','EXECUTION_COMPLETED','OUTCOME_UNKNOWN','RUNNING','CLAIMED'].includes(selected.dispatch_state) ||
          !taskId || busy || running.current || suspendedRef.current) return;
      running.current=true;setBusy(true);setPluginMessage('');
      const controller=new AbortController();active.current=controller;
      try {
        const state=await requestPlugin('OPS_CLEARANCE_START_V1','OPS_CLEARANCE_RESULT_V1',
          {brand_id:brand,task_id:taskId,execution_id:selected.execution_id},controller.signal);
        if(!controller.signal.aborted) setPluginMessage(state==='unavailable'?'插件当前无法执行，请核对插件和当前店铺。':
          state==='unknown'?'执行结果待核对，请先读取原任务。':'插件已回传，请读取原任务核对结果。');
      } catch(error) {
        if(!controller.signal.aborted)setPluginMessage(error instanceof Error?error.message:'插件连接结果待核对。');
      } finally {running.current=false;setBusy(false);}
    });
  }

  async function startNextTask() {
    await withScopeLock(async ()=>{
      if (busy || running.current || taskUnknown || execution?.dispatch_state!=='EXECUTION_COMPLETED' ||
          (rollback && rollback.dispatch_state!=='EXECUTION_COMPLETED') ||
          storageRead('task')!==taskId || ['binding','execution','rollback','upload'].some(kind=>storageRead(kind)!=='')) return;
      const raw=storageRead('history');
      let history:unknown;
      try { history=raw===null ? null : raw ? JSON.parse(raw) : []; } catch { history=null; }
      if (!Array.isArray(history) || !history.every(value=>typeof value==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(value))) {
        setError('历史任务记录无法核对，请保留当前任务。'); return;
      }
      const updated=[...new Set([...history,taskId])];
      if (!storageSave('history',JSON.stringify(updated)) || !storageSave('task','')) {
        setError('无法保存历史任务，请保留当前任务并恢复浏览器存储。'); return;
      }
      setPreviousTasks(updated);
      setTaskId(''); setReceipt(undefined); setRecovered(undefined); setExecution(undefined); setRollback(undefined);
      setExecutionEnabled(false); setRollbackEnabled(false); setBindingState(''); setBindingPending(false);
      setExecutionPending(false); setRollbackPending(false); setTaskUnknown(false);
      setFile(undefined); setRecoveredOriginal(undefined); uploaded.current=undefined;
      clearResult();
    });
  }

  async function recoverPreviousTask(id:string) {
    await withScopeLock(async ()=>{
      if (busy || running.current || taskId || storageRead('task')!=='' ||
          ['binding','execution','rollback','upload'].some(kind=>storageRead(kind)!=='') || !previousTasks.includes(id)) return;
      if (!storageSave('task',id)) { setError('无法保存原任务编号，请恢复浏览器存储。'); return; }
      setTaskId(id); setTaskUnknown(true); clearResult();
    });
  }

  return <section className="dw-surface dw-config-preview" aria-label="清仓配置预览">
    <h2>清仓配置预览</h2>
    {!taskId && previousTasks.length>0 && <details>
      <summary>已完成的原任务</summary>
      {previousTasks.map(id=><p key={id}>{id} <button className="dw-button" type="button" disabled={busy}
        onClick={()=>void recoverPreviousTask(id)}>读回此任务</button></p>)}
    </details>}
    {!result && taskId && <section aria-label="恢复隔离任务">
      <p>发现此前的隔离任务 {taskId}。请先读回状态。</p>
      {app.actions.includes('execute')
        ? <button className="dw-button" type="button" disabled={busy} onClick={()=>void readRecoveredTask()}>读回原任务</button>
        : <p>当前账号缺少隔离任务执行权限，请先核对授权。</p>}
      {recovered && <>
        <p role="status">{recovered.synthetic ? '隔离任务' : '插件任务'}状态 {recovered.state} · 版本 {recovered.revision}
          {recovered.synthetic ? ' · 未写入 Pioneer。' : ' · 请核对执行回执。'}</p>
        {recovered.state==='FROZEN' && !recovered.execution_scope && <button className="dw-button" type="button" disabled={busy || taskUnknown}
          onClick={()=>void isolated('simulate')}>继续隔离验证</button>}
        {recovered.state==='FROZEN' && recovered.execution_scope && <p>插件任务范围已冻结。</p>}
        {recovered.state==='SIMULATED' && <button className="dw-button" type="button" disabled={busy || taskUnknown}
          onClick={()=>void isolated('rollback')}>继续核对隔离回滚</button>}
        {recovered.state==='SIMULATED_ROLLBACK' && <button className="dw-button" type="button" disabled={busy} onClick={()=>{
          setTaskId('');
          setRecovered(undefined);
          setReceipt(undefined);
          storageSave('task','');
        }}>开始新的预览</button>}
      </>}
    </section>}
    <form onSubmit={preview}>
      <fieldset disabled={busy || Boolean(lock && !recoveredOriginal) || Boolean(taskId)}>
        <label>配置类型
          <select value={mode} onChange={event=>{setMode(event.target.value as Mode);clearResult();}}>
            <option value="new">本期新增配置</option>
            <option value="merge" disabled={Boolean(recoveredOriginal)}>合并分类</option>
            <option value="rebuild">重建基线</option>
          </select>
        </label>
        <label>性别<select value={gender} onChange={event=>{setGender(event.target.value);clearResult();}}>
          <option>男</option><option>女</option>
        </select></label>
        <label>分类日期<input type="date" value={day} onChange={event=>{setDay(event.target.value);clearResult();}} required/></label>
        {mode==='merge'
          ? <section aria-label="采集合并来源">
            <p>选择本人登记的浏览器，创建采集后由插件读取当前店铺的来源分类。</p>
            <button className="dw-button" type="button" disabled={busy || !day} onClick={()=>void loadComputers()}>读取本人浏览器</button>
            {computers && <label>选择本人浏览器<select value={selectedDevice} onChange={event=>setSelectedDevice(event.target.value)}>
              <option value="">请选择</option>{computers.map(item=><option key={item.resource_id} value={item.resource_id}>{item.device_name}</option>)}
            </select></label>}
            {computers?.length===0 && <p>没有登记的本人浏览器，请检查插件连接。</p>}
            <button className="dw-button" type="button" disabled={busy || !selectedDevice || !day} onClick={()=>void createSource()}>创建来源采集</button>
            <label>采集编号<input value={sourceId} onChange={event=>{setSourceId(event.target.value);setSourceCollection(undefined);setResult(undefined);}} /></label>
            <button className="dw-button" type="button" disabled={busy || !idPattern.test(sourceId)} onClick={()=>void readSource()}>读回采集状态</button>
            {sourceCollection && <p role="status">采集状态：{sourceCollection.state==='COMPLETED'?'已完成':sourceCollection.state==='RUNNING'?'采集中':'等待插件领取'} · 编号 {sourceCollection.collection_id}</p>}
            {sourceCollection?.state==='READY' && <button className="dw-button" type="button" disabled={busy} onClick={()=>void connectSource()}>连接插件采集来源</button>}
            {sourceMessage && <p role="status">{sourceMessage}</p>}
          </section>
          : <>
            {!canReadOriginal && <p role="status">当前应用缺少原表上传或读回权限。</p>}
            <label>价格原表<input type="file" accept=".xlsx" disabled={!canReadOriginal || Boolean(recoveredOriginal)}
              onChange={event=>{setFile(event.target.files?.[0]);clearResult();}} /></label>
            {recoveredOriginal && <p>已核对原上传文件，可继续生成预览。</p>}
            <label>补品清单<textarea value={supplements} onChange={event=>{setSupplements(event.target.value);clearResult();}} rows={2}/></label>
            <label>剔除清单<textarea value={exclusions} onChange={event=>{setExclusions(event.target.value);clearResult();}} rows={2}/></label>
          </>}
        <button className="dw-button" type="submit" disabled={mode==='merge'?sourceCollection?.state!=='COMPLETED':(!file && !recoveredOriginal) || !canReadOriginal}>
          {busy?'正在预览…':'生成配置预览'}
        </button>
      </fieldset>
    </form>
    {busy && <p role="status">正在核对本次配置范围。</p>}
    {error && <p role="alert">{error}</p>}
    {lock && <p>{recoveredOriginal ? '已读回原上传' : '上传结果待核实'}。操作编号 {lock}。
      {operationReceiptUploadsEnabled() && <Link to="/operations">前往我的操作查看回执</Link>}
      {operationReceiptUploadsEnabled() && employee && !recoveredOriginal && <button className="dw-button" type="button"
        disabled={busy} onClick={()=>void recoverUpload()}>核对原上传回执</button>}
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
      {(result.isolated_task_available || result.execution_task_available) && app.actions.includes('execute') &&
        <section aria-label={result.execution_task_available ? "插件任务" : "隔离任务验证"}>
        {result.isolated_task_available && <p>隔离执行只验证任务和回执，不写入 Pioneer。</p>}
        {taskId && <p>隔离任务编号 {taskId}</p>}
        {receipt && <p role="status">{receipt.state==='FROZEN'?'清单已冻结':
          receipt.state==='SIMULATED'?'模拟执行已回传':'模拟回滚已回传'} · 版本 {receipt.revision}</p>}
        {result.isolated_task_available && !receipt && !taskUnknown && <button className="dw-button" type="button" disabled={busy}
          onClick={()=>void isolated('freeze')}>确认并冻结隔离任务</button>}
        {!receipt && !taskUnknown && employee && <section aria-label="插件任务范围">
          {mode==='merge' && result.collection ? <>
            <p>使用来源采集绑定的本人电脑和店铺。</p>
            <button className="dw-button" type="button" disabled={busy}
              onClick={()=>void isolated('freeze',result.collection!.execution_scope)}>冻结插件任务范围</button>
          </> : <>
          <p>目标店铺标识：{shopId}。执行前仍需核对 Pioneer 当前店铺。</p>
          <button className="dw-button" type="button" disabled={busy} onClick={()=>void loadComputers()}>读取本人浏览器</button>
          {computers && <label>选择本人浏览器<select value={selectedDevice} onChange={event=>setSelectedDevice(event.target.value)}>
            <option value="">请选择</option>{computers.map(item=><option key={item.resource_id} value={item.resource_id}>{item.device_name}</option>)}
          </select></label>}
          {computers?.length===0 && <p>没有登记的本人浏览器，请检查插件连接。</p>}
          <button className="dw-button" type="button" disabled={busy || !idPattern.test(shopId) || !selectedDevice}
            onClick={()=>{const selected=computers?.find(item=>item.resource_id===selectedDevice && Date.parse(item.expires_at)>Date.now());
              if (selected) void isolated('freeze',{shop_id:shopId,resource_id:selected.resource_id,resource_generation:selected.resource_generation});
              else setError('浏览器登记已失效，请重新读取本人浏览器。');}}>冻结插件任务范围</button>
          </>}
        </section>}
        {receipt?.state==='FROZEN' && !receipt.execution_scope && <button className="dw-button" type="button" disabled={busy || taskUnknown}
          onClick={()=>void isolated('simulate')}>执行隔离验证</button>}
        {receipt?.state==='FROZEN' && receipt.execution_scope && <p>插件任务范围已冻结。</p>}
        {receipt?.state==='SIMULATED' && <button className="dw-button" type="button" disabled={busy || taskUnknown}
          onClick={()=>void isolated('rollback')}>核对隔离回滚</button>}
        {taskId && <button className="dw-button" type="button" disabled={busy}
          onClick={()=>void isolated('read')}>读回原任务</button>}
      </section>}
    </section>}
    {(receipt || recovered)?.state==='FROZEN' && (receipt || recovered)?.execution_scope && <section aria-label="隔离任务绑定">
      <p>任务绑定状态：{bindingState || (bindingPending?'待核对':'尚未登记')}</p>
      {execution && <p role="status">{execution.lease_expired ? '租约已过期，结果待核对' : executionStates[execution.dispatch_state]} · 执行编号 {execution.execution_id}</p>}
      {execution && ['QUEUED','EXECUTION_COMPLETED','OUTCOME_UNKNOWN','RUNNING','CLAIMED'].includes(execution.dispatch_state) &&
        <button className="dw-button" type="button" disabled={busy || taskUnknown || suspended} onClick={()=>void connectPlugin(execution)}>
          {execution.dispatch_state==='QUEUED' && !execution.lease_expired ? '连接插件处理原任务' : '通过插件核对原回执'}</button>}
      {pluginMessage && <p role="status">{pluginMessage}</p>}
      {execution?.dispatch_state==='EXECUTION_COMPLETED' && execution.result_ref && execution.sync==='人工确认，非程序验证' &&
        <p>分类编号 {execution.result_ref} · {execution.sync}</p>}
      {rollback && <p role="status">回滚{rollback.lease_expired?'租约已过期，结果待核对':rollback.dispatch_state==='EXECUTION_COMPLETED'?'完成':executionStates[rollback.dispatch_state]} · 执行编号 {rollback.execution_id}</p>}
      {rollback && ['QUEUED','EXECUTION_COMPLETED','OUTCOME_UNKNOWN','RUNNING','CLAIMED'].includes(rollback.dispatch_state) &&
        <button className="dw-button" type="button" disabled={busy || taskUnknown || suspended} onClick={()=>void connectPlugin(rollback)}>
          {rollback.dispatch_state==='QUEUED' && !rollback.lease_expired?'连接插件处理原回滚':'通过插件核对回滚回执'}</button>}
      {execution?.dispatch_state==='EXECUTION_COMPLETED' && (!rollback || rollback.dispatch_state==='EXECUTION_COMPLETED') &&
        <button className="dw-button" type="button" disabled={busy || taskUnknown || executionPending || rollbackPending}
          onClick={()=>void startNextTask()}>保存原任务并开始新预览</button>}
      {rollbackPending && !rollback && <p role="status">回滚提交结果待核对，请读回原任务。</p>}
      {rollbackEnabled && execution?.dispatch_state==='EXECUTION_COMPLETED' && !rollback && !rollbackPending &&
        <button className="dw-button" type="button" disabled={busy || taskUnknown || !app.actions.includes('rollback')}
          onClick={()=>void taskBinding('rollback')}>提交原分类回滚</button>}
      {executionPending && !execution && <p role="status">提交结果待核对，请读回原任务。</p>}
      {executionEnabled && bindingState==='ACTIVE' && !execution && !executionPending &&
        <button className="dw-button" type="button" disabled={busy || taskUnknown || !app.actions.includes('execute')}
          onClick={()=>void taskBinding('enqueue')}>提交给本人插件</button>}
      {!bindingPending && bindingState!=='ACTIVE' && <button className="dw-button" type="button" disabled={busy || taskUnknown}
        onClick={()=>void taskBinding('prepare')}>登记隔离任务</button>}
      {bindingState==='PENDING' && storageRead('binding')===taskId+':prepare' && <button className="dw-button" type="button" disabled={busy || taskUnknown}
        onClick={()=>void taskBinding('bind')}>确认绑定原任务</button>}
      {bindingState==='EXPIRED' && storageRead('binding')==='' && <button className="dw-button" type="button" disabled={busy || taskUnknown || !app.actions.includes('execute')}
        onClick={()=>void taskBinding('bind')}>续期原任务绑定</button>}
      <button className="dw-button" type="button" disabled={busy} onClick={()=>void taskBinding('read')}>核对任务绑定状态</button>
    </section>}
  </section>;
}
