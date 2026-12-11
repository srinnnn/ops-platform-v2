import {keepDialogTabFocus} from '../ui/dialogFocus';
import React, {useEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {DeskPageHeading} from '../layout/DigitalWorkspaceShell';
import {ApiError, coreList, coreRequest, type CorePage} from '../api/core';
import {brandName, type Application, type Brand} from './catalog';
import {taskCreationPath, workbenches} from './TaskLaunch';
import {workflowTemplateEndpoint as endpoint,isAnfReviewPreset,type AnfTemplateDraft,type TemplateScope,type WorkflowTemplate} from './workflowTemplate';
import {pendingWorkflowTemplate,submitWorkflowTemplate,pendingTemplateArchive,archiveWorkflowTemplate} from '../api/workflowTemplateSubmission';

const templateFilters = [
  {value:'', label:'全部模板'},
  {value:'personal', label:'我的模板'},
  {value:'company', label:'公司公共模板'},
] as const;

export function WorkflowTemplatesHeading({action}: {action?: React.ReactNode}) {
  return <DeskPageHeading title="我的工作流" eyebrow="MY WORKFLOWS" meta={action}
    subtitle="个人模板由自己管理；公司公共模板由管理员发布。模板复用配置，不继承账号凭证或授权。"/>;
}

export default function WorkflowTemplates({brand, brands, apps, admin, readApps,employee='',draft,onDraftConsumed}: {
  brand: string; brands: Brand[]; apps: Application[]; admin: boolean; readApps?:(id:string, signal:AbortSignal)=>Promise<Application[]>;
  employee?:string;draft?:AnfTemplateDraft;onDraftConsumed?:(draft:AnfTemplateDraft)=>void;
}) {
  const [scopeFilter, setScopeFilter] = useState<(typeof templateFilters)[number]['value']>('');
  const [page, setPage] = useState<CorePage<WorkflowTemplate> | null>(null);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [appId, setAppId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [scope, setScope] = useState<TemplateScope>('personal');
  const request = useRef<AbortController|null>(null);
  const active = useRef(false);
  const inFlight = useRef(false);
  const submission = useRef<{intent: string; key: string}|null>(null);
  const appDirectory = apps.filter(app => app.active && app.actions.includes('view'));
  const [open,setOpen]=useState(false);
  const [selectedBrand,setSelectedBrand]=useState('');
  const [moduleId,setModuleId]=useState('');
  const [loaded,setLoaded]=useState<{brand:string; apps:Application[]; error?:boolean}>();
  const dialog=useRef<HTMLDialogElement>(null);
  const opener=useRef<HTMLButtonElement>(null);
  const [presetDraft,setPresetDraft]=useState<AnfTemplateDraft>();
  const consumedDraft=useRef<AnfTemplateDraft|undefined>(undefined);
  const preset=presetDraft?.employee_id===employee&&presetDraft.brand_id===selectedBrand&&presetDraft.application_id===appId&&moduleId==='P4'?presetDraft.preset:undefined;
  const afConfiguration=appId==='p4-anf-hco-review'&&['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'].includes(selectedBrand);
  const [pendingCreate,setPendingCreate]=useState(false);
  const [pendingArchive,setPendingArchive]=useState(false);
  useEffect(()=>{
    if(!employee)return;
    try{setPendingCreate(Boolean(pendingWorkflowTemplate(employee)));setPendingArchive(Boolean(pendingTemplateArchive(employee)));}catch(error){setPendingCreate(true);setPendingArchive(true);setActionError(error instanceof Error?error.message:'原模板尚未核实。');}
  },[employee]);
  useEffect(()=>{
    if(!draft||consumedDraft.current===draft)return;
    consumedDraft.current=draft;
    if(draft.employee_id!==employee||typeof draft.name!=='string'||draft.application_id!=='p4-anf-hco-review'||!isAnfReviewPreset(draft.preset)||
      !brands.some(item=>item.brand_id===draft.brand_id&&item.status==='ACTIVE')){setActionError('原模板配置与当前员工或品牌不符。');return;}
    setSelectedBrand(draft.brand_id);setModuleId('P4');setAppId(draft.application_id);setName([...draft.name].slice(0,60).join(''));
    setDescription('');setScope('personal');setPresetDraft(structuredClone(draft));setOpen(true);
  },[draft,employee,brands]);
  const brandAllowed=brands.some(item=>item.brand_id===selectedBrand && item.status==='ACTIVE');
  const selectedApps=brandAllowed ? (selectedBrand===brand ? appDirectory : loaded?.brand===selectedBrand ? loaded.apps : []) : [];
  const availableApps=selectedApps.filter(item=>item.module_id===moduleId && item.active && item.actions.includes('view'));
  const allowedApp=availableApps.some(item=>item.application_id===appId);
  useEffect(()=>{
    if(!open || !selectedBrand || !brandAllowed || selectedBrand===brand || !readApps)return;
    const controller=new AbortController();
    setLoaded(undefined);
    readApps(selectedBrand,controller.signal).then(list=>{
      if(!controller.signal.aborted)setLoaded({brand:selectedBrand,apps:list});
    }).catch(()=>{if(!controller.signal.aborted)setLoaded({brand:selectedBrand,apps:[],error:true});});
    return ()=>controller.abort();
  },[open,selectedBrand,brandAllowed,brand,readApps,brands]);
  useEffect(()=>{
    if(!open || !dialog.current)return;
    const modal=dialog.current;
    modal.showModal();
    return ()=>{modal.close();opener.current?.focus({preventScroll:true});};
  },[open]);
  function startCreate(){
    setSelectedBrand(brand || '');setModuleId('');setAppId('');setName('');setDescription('');
    setScope('personal');setActionError('');setLoaded(undefined);setPresetDraft(undefined);setOpen(true);
  }


  function closeCreate(){
    setOpen(false);
    if(consumedDraft.current)onDraftConsumed?.(consumedDraft.current);
  }

  async function load(filter: string, cursor?: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setReadError('');
    if (!cursor) setPage(null);
    const query = new URLSearchParams();
    if (brand) query.set('brand_id', brand);
    if (filter) query.set('scope', filter);
    if (cursor) query.set('cursor', cursor);
    try {
      const result = await coreList<WorkflowTemplate>(query.size ? `${endpoint}?${query}` : endpoint, controller.signal);
      if (!controller.signal.aborted) setPage(previous => ({
        items: cursor && previous ? [...previous.items, ...result.items.filter(row => !previous.items.some(item => item.template_id === row.template_id))] : result.items,
        next_cursor: result.next_cursor,
      }));
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) setPage(null);
        setReadError(error instanceof Error ? error.message : '无法读取工作流模板。');
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    active.current = true;
    return () => {active.current = false;};
  }, []);

  useEffect(() => {
    void load(scopeFilter);
    return () => request.current?.abort();
  }, [brand, scopeFilter, apps]);

  async function save(path: string, body: object, message: string, onSuccess?: () => void) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setActionError('');
    setNotice('');
    const intent = JSON.stringify([path, body]);
    if (submission.current?.intent !== intent) submission.current = {intent, key: crypto.randomUUID()};
    try {
      await coreRequest(path, {method: 'POST', body, idempotencyKey: submission.current.key});
      if (!active.current) return;
      submission.current = null;
      onSuccess?.();
      setNotice(message);
      await load(scopeFilter);
    } catch (error) {
      if (!active.current) return;
      setActionError(error instanceof Error ? error.message : '操作结果未能确认，请刷新核对。');
      if (error instanceof ApiError && [401, 403, 404, 409].includes(error.status)) await load(scopeFilter);
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  }

  async function archive(template?:WorkflowTemplate) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setActionError('');
    setNotice('');
    try {
      await archiveWorkflowTemplate(employee,template,new AbortController().signal);
      if (!active.current) return;
      setPendingArchive(false);setNotice('模板已归档。');
      await load(scopeFilter);
    } catch (error) {
      if (!active.current) return;
      try{setPendingArchive(Boolean(pendingTemplateArchive(employee)));}catch{setPendingArchive(true);}
      setActionError(error instanceof Error ? error.message : '操作结果未能确认，请刷新核对。');
      if (error instanceof ApiError && [401, 403, 404, 409].includes(error.status)) await load(scopeFilter);
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  }

  async function recoverCreate(){
    if(inFlight.current)return;inFlight.current=true;setBusy(true);setActionError('');
    try{
      const pending=pendingWorkflowTemplate(employee);if(!pending)throw Error('没有找到原模板提交，请刷新核对。');
      const template=await submitWorkflowTemplate(employee,pending.body,new AbortController().signal);
      if(!active.current)return;setPendingCreate(false);closeCreate();setNotice(template.archived?'原模板已保存并归档。':'原模板已保存。');await load(scopeFilter);
    }catch(error){if(active.current)setActionError(error instanceof Error?error.message:'原模板保存结果仍待核实。');}
    finally{inFlight.current=false;if(active.current)setBusy(false);}
  }
  async function createAnf(){
    if(inFlight.current||!employee||!preset||pendingCreate)return;
    inFlight.current=true;setBusy(true);setActionError('');setNotice('');
    try{
      const template=await submitWorkflowTemplate(employee,{brand_id:selectedBrand,application_id:appId,name:name.trim(),description:description.trim(),scope,preset},new AbortController().signal);
      if(!active.current)return;
      closeCreate();setPendingCreate(false);setNotice(template.archived?'原模板已保存并归档。':scope==='company'?'公司模板已发布。':'个人模板已保存。');await load(scopeFilter);
    }catch(error){if(active.current){try{setPendingCreate(Boolean(pendingWorkflowTemplate(employee)));}catch{setPendingCreate(true);}setActionError(error instanceof Error?error.message:'原模板保存结果待核实。');}}
    finally{inFlight.current=false;if(active.current)setBusy(false);}
  }

  function create(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || !brandAllowed || !allowedApp || !name.trim() || afConfiguration&&(!employee||!preset||pendingCreate)) return;
    if(afConfiguration&&preset){void createAnf();return;}
    void save(endpoint, {brand_id: selectedBrand, application_id: appId, name: name.trim(), description: description.trim(), scope},
      scope === 'company' ? '公司模板已发布。' : '个人模板已保存。', () => {setOpen(false);});
  }

  return <>
    <WorkflowTemplatesHeading action={
      <button type="button" className="dw-button primary" ref={opener} onClick={startCreate}>＋ 创建个人模板</button>
    }/>
    {open && <dialog onKeyDown={keepDialogTabFocus} ref={dialog} className="task-create-dialog" aria-labelledby="workflow-template-title"
      onCancel={event=>{event.preventDefault();if(!busy)closeCreate();}}>
      <form className="task-create-content fb-card" onSubmit={create}>
      <header className="task-create-heading"><h2 id="workflow-template-title">创建个人模板</h2>
        <button className="task-create-close" type="button" aria-label="关闭创建模板" disabled={busy} onClick={closeCreate}>×</button>
      </header>
      <label>模板名称<input required maxLength={60} disabled={busy} value={name} onChange={event=>setName(event.target.value)}/></label>
      <label>默认品牌<select required value={brandAllowed?selectedBrand:''} disabled={busy} onChange={event=>{
        setSelectedBrand(event.target.value);setModuleId('');setAppId('');setLoaded(undefined);
      }}><option value="">请选择品牌</option>{brands.filter(item=>item.status==='ACTIVE').map(item=>
        <option key={item.brand_id} value={item.brand_id}>{brandName(item)}</option>)}</select></label>
      <label>业务工作台<select required value={moduleId} disabled={busy || !brandAllowed} onChange={event=>{
        setModuleId(event.target.value);setAppId('');
      }}><option value="">请选择工作台</option>{workbenches.filter(item=>selectedApps.some(app=>app.module_id===item.module)).map(item=>
        <option key={item.id} value={item.module}>{item.label}</option>)}</select></label>
      {brandAllowed && selectedBrand!==brand && loaded?.brand!==selectedBrand && <p role="status">正在读取品牌应用…</p>}
      {loaded?.brand===selectedBrand && loaded?.error && <p role="alert">无法读取该品牌的应用。</p>}
      {brandAllowed && (selectedBrand===brand || loaded?.brand===selectedBrand && !loaded.error) && !selectedApps.length &&
        <p role="status">当前品牌没有可用于新建模板的应用。</p>}
      <label>应用<select required value={allowedApp ? appId : ''} disabled={busy || !moduleId} onChange={event => setAppId(event.target.value)}>
        <option value="" disabled>请选择应用</option>
        {availableApps.map(app => <option key={app.application_id} value={app.application_id}>{app.name}</option>)}
      </select></label>
      {admin && <label>模板范围<select disabled={busy} value={scope} onChange={event => setScope(event.target.value as TemplateScope)}>
        <option value="personal">个人模板</option><option value="company">公司模板</option>
      </select></label>}

      {afConfiguration&&!preset&&<p role="status">请先在<Link to={taskCreationPath(selectedBrand,'P4',appId)}>复查准备</Link>核对原表，再保存本次配置为模板。</p>}
      {preset&&<p>已带入本次复查配置；使用模板时需要重新选择原表并核对范围。</p>}
      <label>说明<textarea maxLength={500} disabled={busy} value={description} onChange={event => setDescription(event.target.value)}/></label>
      <p>保存模板不会保存账号凭证、浏览器登录态、个人授权或一次性审批结果。</p>
      {actionError && <p role="alert">{actionError}</p>}
      <footer className="task-create-actions"><button type="button" className="dw-button" disabled={busy} onClick={closeCreate}>取消</button>
      <button className="dw-button primary" disabled={busy || !allowedApp || !name.trim() || afConfiguration&&(!employee||!preset||pendingCreate)}>{scope==='company'?'发布公司模板':'保存个人模板'}</button></footer>
    </form></dialog>}
    {notice && <p role="status">{notice}</p>}
    {pendingCreate&&<p role="status">有一项模板保存结果待核实。 <button type="button" className="dw-button" disabled={busy} onClick={()=>void recoverCreate()}>核对原模板</button></p>}
    {pendingArchive&&<p role="status">有一项模板归档结果待核实。 <button type="button" className="dw-button" disabled={busy} onClick={()=>void archive()}>核对原归档</button></p>}
    {!open && actionError && <p role="alert">{actionError}</p>}
    <div className="dw-home-task-tabs" role="group" aria-label="模板范围">
      {templateFilters.map(filter => <button type="button" key={filter.value} disabled={busy}
        aria-pressed={scopeFilter===filter.value} onClick={() => setScopeFilter(filter.value)}>{filter.label}</button>)}
    </div>
    <section aria-label="工作流模板列表">
      <header className="dw-home-section-heading">
        <h2>可用模板</h2>
        <span>模板版本和适用范围以正式系统为准</span>
      </header>
      <button className="dw-button" disabled={busy || loading} onClick={() => void load(scopeFilter)}>刷新模板</button>
      {readError && <p role="alert">{readError}</p>}
      {loading && <p role="status">正在读取模板…</p>}
      {!loading && !readError && page?.items.length === 0 && <p className="dw-empty">当前范围没有工作流模板。</p>}
      {page && <ul className="dw-task-list">{page.items.map(template => {
        const owner = brands.find(item => item.brand_id === template.brand_id);
        const application = template.brand_id === brand && appDirectory.find(item => item.application_id === template.application_id);
        const canUse = template.can_use === true && !template.archived && workbenches.some(item => item.module === template.module_id) &&
          (brand ? application && application.module_id === template.module_id && application.actions.includes('execute') : owner?.status === 'ACTIVE');
        return <li key={template.template_id} className="dw-template-list-row">
          <span className="dw-template-domain" aria-hidden="true">{template.module_id.toUpperCase()}</span>
          <div><strong>{template.name}</strong>
            <small>{owner ? brandName(owner) : template.brand_id} · {application ? application.name : template.application_id}{template.description && <> · {template.description}</>}</small>
          </div>
          <small>{template.scope === 'company' ? '公司模板' : '个人模板'}</small>
          <div className="dw-template-row-actions">
          {canUse && <Link className="dw-button" aria-label={`使用${template.name}`}
            state={{returnSection:'templates',returnBrandId:brand}}
            to={taskCreationPath(template.brand_id, template.module_id, template.application_id, template.template_id)}>使用模板</Link>}
          {(template.scope === 'personal' || admin) && <button className="dw-button" disabled={busy || loading || template.application_id==='p4-anf-hco-review'&&(!employee||pendingArchive)} aria-label={`归档${template.name}`}
            onClick={() => {if(template.application_id==='p4-anf-hco-review')void archive(template);else void save(`${endpoint}/${encodeURIComponent(template.template_id)}/archives`, {expected_revision: template.revision}, '模板已归档。');}}>归档</button>}
          </div>
        </li>;
      })}</ul>}
      {page?.next_cursor && <button className="dw-button" disabled={busy || loading} onClick={() => void load(scopeFilter, page.next_cursor!)}>加载更多模板</button>}
    </section>
  </>;
}
