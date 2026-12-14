import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {describeAnfFile, prepareAnfWorkbook, filterAnfWorkbook, previewAnfWorkbook, readAnfTask,
  type AnfScope, type AnfInspection, type AnfFilterValues, type AnfPreview, type AnfSelection,
  type AnfSheetFilter, type AnfTask} from '../api/anfReview';
import {startAnfSubmission, getPendingAnfSubmission, resumeAnfSubmission, archiveCompletedAnfSubmission,correctRejectedAnfSchedule} from '../api/anfReviewSubmission';
import {readAnfTaskMetadata, prepareAnfTaskMetadata, confirmAnfTaskMetadata, renewUnappliedAnfMetadata, type AnfTaskMetadata} from '../api/anfReviewMetadata';
import {TaskStepNotApplied} from '../api/taskStepFailure';
import {readReviewCollection, type ReviewCollection} from '../api/reviewCollections';
import {CollectionDetail} from './AnfReviewCollectionDetail';
import {pilotLaunchUrl, pilotScope} from './pilotHandoff';
import type {NotificationPreference} from '../api/taskNotifications';
import {isAnfReviewPreset,type AnfReviewPreset} from './workflowTemplate';

const emptySelection = (): AnfSelection => ({sheets:[],baseline_sheet:null,filters:[],product_source:'DATA_QUERY'});
const message = (cause: unknown) => cause instanceof Error ? cause.message : '暂时无法核对，请保留原任务后重试。';
type Props = {scope: AnfScope; taskName: string; plannedTime: string | null; notification?: NotificationPreference;
  suspended?: boolean; onBack:()=>void; onDenied:(cause: unknown)=>void; onSubmitted?:()=>void;
  preset?:AnfReviewPreset;onSaveTemplate?:(preset:AnfReviewPreset)=>void};

export default function AnfReviewPreparation({scope,taskName,plannedTime,notification,suspended=false,onBack,onDenied,onSubmitted,preset,onSaveTemplate}: Props) {
  const [file,setFile] = useState<File|null>(null);
  const [verified,setInspection] = useState<AnfInspection>();
  const [draftSheets,setDraftSheets] = useState<AnfInspection['sheets']>();
  const inspection = draftSheets ? {sheets:draftSheets, preparation:undefined} : verified;
  const [selection,setSelection] = useState<AnfSelection>(emptySelection);
  const [activity,setActivity] = useState('');
  const [preview,setPreview] = useState<AnfPreview>();
  const [filterSheet,setFilterSheet] = useState('');
  const [filterColumn,setFilterColumn] = useState('');
  const [filterValues,setFilterValues] = useState<AnfFilterValues>();
  const [pickedValues,setPickedValues] = useState<string[]>([]);
  const [task,setTask] = useState<AnfTask>();
  const [facts,setFacts] = useState<ReviewCollection>();
  const [pending,setPending] = useState(false);
  const [metadata,setMetadata] = useState<AnfTaskMetadata>();
  const [metadataReady,setMetadataReady] = useState(false);
  const submissionKey=useRef<string|null>(null);
  const [failedStep,setFailedStep] = useState<TaskStepNotApplied>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [correctedTime,setCorrectedTime]=useState('');
  const [correctedReminder,setCorrectedReminder]=useState('');
  const request = useRef<AbortController|null>(null);
  const readingWorkbook = useRef(false);
  const uploadingOriginal = useRef(false);
  const permissionCheck = useRef<Promise<void>|null>(null);
  const scopeKey = JSON.stringify(scope);
  useEffect(()=>{
    try {const journal=getPendingAnfSubmission(scope);setPending(Boolean(journal));
      submissionKey.current=journal?.key??null;
      if (journal) setMetadata(readAnfTaskMetadata(scope,journal.key)??undefined);}
    catch(cause) {setPending(true);setError(message(cause));}
  },[scopeKey]);
  useLayoutEffect(()=>()=>request.current?.abort(),[scopeKey]);
  useLayoutEffect(()=>{
    if (!suspended || request.current?.signal.aborted) return;
    if (!uploadingOriginal.current) {
      if (!readingWorkbook.current) request.current?.abort();
      return;
    }
    // The original PUT has already been sent. Hold its next write until TaskLaunch rechecks access.
    let resume!:()=>void;
    permissionCheck.current=new Promise<void>(resolve=>{resume=resolve;});
    return ()=>{permissionCheck.current=null;resume();};
  },[suspended,scopeKey]);

  async function run(operation:(signal:AbortSignal)=>Promise<void>, readOnlyWorkbook=false) {
    if (request.current || suspended) return;
    const controller = new AbortController(); request.current=controller;readingWorkbook.current=readOnlyWorkbook;setBusy(true);setError('');
    try {await operation(controller.signal);}
    catch(cause) {if (!controller.signal.aborted) {if(cause instanceof TaskStepNotApplied)setFailedStep(cause);setError(message(cause));onDenied(cause);}}
    finally {if (request.current===controller) {request.current=null;readingWorkbook.current=false;setBusy(false);}}
  }
  function changed(next:AnfSelection) {setSelection(next);setPreview(undefined);setFilterValues(undefined);setPickedValues([]);}
  function sheetFilter(name:string):AnfSheetFilter {
    return selection.filters.find(item=>item.sheet_name===name) ?? {sheet_name:name,price_flags:['RL'],columns:[]};
  }
  function replaceFilter(value:AnfSheetFilter) {
    changed({...selection,filters:[...selection.filters.filter(item=>item.sheet_name!==value.sheet_name),value]});
  }
  function chooseSheet(name:string,checked:boolean) {
    const defaults = inspection?.sheets.find(sheet=>sheet.name===name)?.price_flag_options.some(option=>option.value==='RL') ? ['RL'] : [];
    changed({...selection,sheets:checked?[...selection.sheets,name]:selection.sheets.filter(item=>item!==name),
      filters:[...selection.filters.filter(item=>item.sheet_name!==name),...(checked?[{sheet_name:name,price_flags:defaults,columns:[]}]:[])],
      baseline_sheet:selection.baseline_sheet===name?null:selection.baseline_sheet});
    setFilterSheet('');setFilterColumn('');
  }
  async function readFacts(current:AnfTask,signal:AbortSignal) {
    const projected = await readReviewCollection({actorId:scope.employee_id,brandId:scope.brand_id,view:'employee'},current.task_id,signal);
    if (!signal.aborted) setFacts(projected);
    return projected;
  }
  const validSheets = inspection?.sheets.filter(sheet=>sheet.valid) ?? [];
  const selectedSheet = validSheets.find(sheet=>sheet.name===filterSheet);
  const filter = sheetFilter(filterSheet);
  const chosen = selectedSheet?.headers.find(column=>String(column.index)===filterColumn);
  const frozen = (busy && !draftSheets) || suspended || pending;
  const launchScope = task?.state==='QUEUED' && metadataReady && facts?.execution_id===task.execution_id
    ? pilotScope(scope.brand_id,scope.application_id,task.task_id) : null;
  const configuredSheets = [...selection.sheets,...(selection.baseline_sheet?[selection.baseline_sheet]:[])];

  function applyPreset(result:AnfInspection) {
    if(!preset)return;
    if(!isAnfReviewPreset(preset))throw new Error('模板参数不完整，请回到我的工作流核对。');
    const parameters=preset.parameters,names=[...parameters.sheets,...(parameters.baseline_sheet?[parameters.baseline_sheet]:[])];
    if(names.some(name=>!result.sheets.some(sheet=>sheet.name===name&&sheet.valid))||
      parameters.filters.some(filter=>filter.price_flags.some(flag=>!result.sheets.find(sheet=>sheet.name===filter.sheet_name)?.price_flag_options.some(option=>option.value===flag)))||
      preset.column_headers.some(header=>!result.sheets.find(sheet=>sheet.name===header.sheet_name)?.headers.some(column=>column.index===header.column_index&&column.label===header.label)))
      throw new Error('模板的工作表、标记或筛选列与本次原表不一致，请重新核对配置。');
    const {activity_id,...originalSelection}=structuredClone(parameters);
    setActivity(activity_id);setSelection(originalSelection);setFilterSheet('');setFilterColumn('');
  }

  function saveTemplate() {
    if(!preview||pending||!onSaveTemplate||!inspection)return;
    const value:AnfReviewPreset={kind:'af-hco-review',schema_version:1,parameters:{...selection,activity_id:activity},
      column_headers:selection.filters.flatMap(filter=>filter.columns.map(column=>({sheet_name:filter.sheet_name,column_index:column.column_index,
        label:inspection.sheets.find(sheet=>sheet.name===filter.sheet_name)?.headers.find(header=>header.index===column.column_index)?.label??''})))};
    if(!isAnfReviewPreset(value)){setError('配置尚不适合保存为模板，请核对原表范围和筛选条件。');return;}
    onSaveTemplate(structuredClone(value));
  }

  async function submit(signal:AbortSignal) {
    if (!file) throw new Error('请选择本次任务使用的同一份原表。');
    let journal = getPendingAnfSubmission(scope);
    if((journal?.key??null)!==submissionKey.current)throw new Error('原提交记录已在其他页面变化，请回原任务核对。');
    if (!journal) {
      if (!preview || !/^P[0-9]+$/.test(activity)) throw new Error('请先核对活动编号和原表范围。');
      const parameters={...selection,activity_id:activity};
      journal=plannedTime
        ?await startAnfSubmission(scope,file,parameters,new Date(plannedTime).toISOString(),preview)
        :await startAnfSubmission(scope,file,parameters,undefined,preview);
      submissionKey.current=journal.key;
    }
    setPending(true);
    let settings=readAnfTaskMetadata(scope,journal.key);
    if (!settings) {
      if (journal.attempted.create) throw new Error('缺少首次确认的任务设置，请保留原记录并核对我的操作。');
      settings=await prepareAnfTaskMetadata(scope,journal.key,taskName,notification);
    }
    if (!signal.aborted) setMetadata(settings);
    const current = await resumeAnfSubmission(scope,file,signal,journal.key,async receipt=>{
      uploadingOriginal.current=true;
      try {
        const uploaded=await receipt;
        while (permissionCheck.current) await permissionCheck.current;
        signal.throwIfAborted();
        return uploaded;
      } finally {uploadingOriginal.current=false;}
    });
    if (!signal.aborted) setTask(current);
    if (!current.execution_id) throw new Error(current.schedule_rejection?'原排期未生效，请修正原任务的计划时间。':'尚未查到原任务的执行记录，请保留原任务。');
    await confirmAnfTaskMetadata(scope,journal.key,current.execution_id,signal);
    if (!signal.aborted) setMetadataReady(true);
    const observed=await readFacts(current,signal);
    if(!signal.aborted&&onSubmitted){
      if(observed.execution_id!==current.execution_id)throw new Error('任务与执行记录尚未核实，请保留原任务。');
      await archiveCompletedAnfSubmission(scope,{key:journal.key,task_id:current.task_id,execution_id:current.execution_id});
      if(!signal.aborted)onSubmitted();
    }
  }
  return <section className="anf-review-preparation" aria-label="AF和HCO复查准备">
    <header className="dw-home-section-heading"><h3>{scope.brand_id==='e4df136a99874a164cf5910e8f8921c9'?'AF':'HCO'} 活动复查</h3>
      <button type="button" className="dw-button" disabled={busy} onClick={onBack}>返回任务设置</button></header>
    <p>{metadata?.name.display_name??taskName}</p>
    {pending && !task && <p role="status">已有本次提交记录，请选择同一份原表查回原任务。</p>}
    <fieldset disabled={busy||suspended||Boolean(task)} className="anf-review-file">
      <legend>复查原表</legend>
      <div className="dw-task-scope"><label>Excel 原表<input type="file" accept=".xlsx" onChange={event=>{
        const selected = event.target.files?.[0]??null;
        if (selected && !pending) void describeAnfFile(selected).catch(()=>{}); // Local digest only. Read reports any file error.
        setFile(selected);setInspection(undefined);setPreview(undefined);setFilterValues(undefined);
        if (!pending) {setSelection(emptySelection());setFilterSheet('');setFilterColumn('');}
      }}/></label></div>
      {!pending && <button type="button" className="dw-button" disabled={!file} onClick={()=>void run(async signal=>{
        if (!file) return;
        setPreview(undefined);
        try {
          const result = await prepareAnfWorkbook(scope,file,signal,sheets=>{
            if (!signal.aborted && !preset && !verified) setDraftSheets(sheets);
          });
          if (!signal.aborted) {setInspection(result);applyPreset(result);}
        } catch (cause) {
          if (!signal.aborted && !verified) {
            changed(emptySelection());setFilterSheet('');setFilterColumn('');
          }
          throw cause;
        } finally {
          if (!signal.aborted) setDraftSheets(undefined);
        }
      },true)}>读取原表</button>}
    </fieldset>
    {busy && readingWorkbook.current && <WorkbookProgress canSelect={Boolean(draftSheets)}/>}
    {!pending && inspection && <fieldset disabled={frozen} className="anf-review-fields">
      <legend>复查范围</legend>
      <div className="dw-task-scope"><label>活动编号<input value={activity} onChange={event=>{setActivity(event.target.value.trim());setPreview(undefined);}} placeholder="P 开头的活动编号" required pattern="P[0-9]+" maxLength={80}/></label>
        <label>商品来源<select value={selection.product_source} onChange={event=>changed({...selection,product_source:event.target.value as AnfSelection['product_source']})}>
          <option value="DATA_QUERY">数据查询</option><option value="PAGE">活动商品页面</option></select></label></div>
      <fieldset><legend>复查工作表</legend>{validSheets.map(sheet=><label key={sheet.name} className="task-create-check">
        <input type="checkbox" disabled={!sheet.price_flag_options.length} checked={selection.sheets.includes(sheet.name)} onChange={event=>chooseSheet(sheet.name,event.target.checked)}/>{sheet.name}
      </label>)}</fieldset>
      {inspection.sheets.filter(sheet=>!sheet.valid).map(sheet=><p key={sheet.name} role="status">{sheet.name}：{sheet.error??'表头不符合复查要求'}</p>)}
      <div className="dw-task-scope"><label>累计基准<select value={selection.baseline_sheet??''} onChange={event=>{
        const name=event.target.value, basis=validSheets.find(sheet=>sheet.name===name);
        changed({...selection,baseline_sheet:name||null,filters:[...selection.filters.filter(item=>selection.sheets.includes(item.sheet_name)),
          ...(basis?[{sheet_name:name,price_flags:basis.price_flag_options.some(option=>option.value==='RL')?['RL']:[],columns:[]}]:[])]});
        setFilterSheet('');setFilterColumn('');
      }}>
        <option value="">不使用累计基准</option>{validSheets.filter(sheet=>!selection.sheets.includes(sheet.name)&&sheet.price_flag_options.length>0).map(sheet=><option key={sheet.name} value={sheet.name}>{sheet.name}</option>)}</select></label></div>
      {configuredSheets.map(name=>{
        const sheet = validSheets.find(item=>item.name===name)!;
        const configured = sheetFilter(name);
        return <div key={name}><fieldset><legend>{name} · Price Flag</legend>
          {sheet.price_flag_options.map(option=><label key={option.value} className="task-create-check"><input type="checkbox" checked={configured.price_flags.includes(option.value)}
            onChange={event=>replaceFilter({...configured,price_flags:event.target.checked?[...configured.price_flags,option.value]:configured.price_flags.filter(value=>value!==option.value)})}/>{option.value}（{option.count}）</label>)}</fieldset>
          {configured.columns.length>0 && <ul>{configured.columns.map(column=><li key={column.column_index}>
            {sheet.headers.find(header=>header.index===column.column_index)?.label}：{column.values.length} 个筛选值
            <button type="button" className="dw-button" onClick={()=>replaceFilter({...configured,columns:configured.columns.filter(value=>value.column_index!==column.column_index)})}>移除筛选</button>
          </li>)}</ul>}
        </div>;
      })}
      {selection.sheets.length>0 && <details><summary>添加列筛选</summary>
        <div className="dw-task-scope"><label>工作表<select value={filterSheet} onChange={event=>{setFilterSheet(event.target.value);setFilterColumn('');setFilterValues(undefined);setPickedValues([]);}}>
          <option value="">请选择工作表</option>{configuredSheets.map(name=><option key={name} value={name}>{name}</option>)}</select></label>
          <label>筛选列<select value={filterColumn} onChange={event=>{setFilterColumn(event.target.value);setFilterValues(undefined);setPickedValues([]);}}>
            <option value="">请选择列</option>{selectedSheet?.headers.filter(column=>column.index!==selectedSheet.fields.brand&&column.index!==selectedSheet.fields.flag&&
              !filter.columns.some(value=>value.column_index===column.index)).map(column=><option key={column.index} value={column.index}>{column.label}</option>)}</select></label></div>
        <button type="button" className="dw-button" disabled={busy||!chosen||!file} onClick={()=>void run(async signal=>{
          if (!file || !chosen) return;
          const result = await filterAnfWorkbook(scope,file,{...filter,column_index:chosen.index},signal,inspection?.preparation);
          if (!signal.aborted) {setFilterValues(result);setPickedValues([]);}
        },true)}>读取可选值</button>
        {filterValues && <><div className="dw-task-scope"><label>筛选值<select multiple aria-label="原表筛选值" value={pickedValues}
          onChange={event=>setPickedValues([...event.target.selectedOptions].map(option=>option.value))}>
          {filterValues.values.map(value=><option key={value.key} value={value.key}>{value.label}（{value.count}）</option>)}</select></label></div>
          <button type="button" className="dw-button" disabled={!pickedValues.length||!chosen} onClick={()=>{
            if (chosen) replaceFilter({...filter,columns:[...filter.columns,{column_index:chosen.index,values:pickedValues}]});
          }}>应用筛选</button></>}
      </details>}
      <button type="button" className="dw-button" disabled={busy||!file||!selection.sheets.length||configuredSheets.some(name=>!sheetFilter(name).price_flags.length)} onClick={()=>void run(async signal=>{
        if (!file) return;
        const result = await previewAnfWorkbook(scope,file,selection,signal,inspection?.preparation);
        if (!signal.aborted) setPreview(result);
      },true)}>核对原表范围</button>
    </fieldset>}
    {preview && <section aria-label="原表范围预览"><h4>本次原表范围</h4><div className="station-table"><table>
      <thead><tr><th>工作表</th><th>原表行数</th><th>选中行数</th><th>独立商品</th><th>累计基准</th></tr></thead>
      <tbody>{preview.sheets.map(sheet=><tr key={sheet.sheet_name}><th scope="row">{sheet.sheet_name}</th><td>{sheet.data_rows}</td><td>{sheet.matched_rows}</td>
        <td>{sheet.unique_count}</td><td>{sheet.is_baseline?'是':'—'}</td></tr>)}</tbody></table></div>
      <p>{preview.additive_checked?'累计新增口径已核对。':'本次不使用累计基准。'}</p></section>}
    {error && <p role="alert">{error}</p>}
    {busy && !readingWorkbook.current && <p role="status">正在核对原表或原任务…</p>}
    {!task && <footer className="task-create-actions">{onSaveTemplate&&preview&&!pending&&<button type="button" className="dw-button" disabled={busy||suspended} onClick={saveTemplate}>保存为模板</button>}
      <button type="button" className="dw-button anf-review-submit" disabled={busy||suspended||!file||
      (!pending&&(!preview||!/^P[0-9]+$/.test(activity)))} onClick={()=>void run(submit)}>{pending?'核对并继续原任务':'确认原表并创建任务'}</button></footer>}
    {task && <section aria-label="本次复查任务">{!facts&&<h4>任务 {task.task_id}</h4>}
      {task.schedule_rejection&&<fieldset disabled={busy||suspended} className="anf-review-fields"><legend>修正计划时间</legend>
        <p>原计划未生效，修改时间后仍使用本任务，不会改为立即执行。</p>
        <label>新的计划时间<input type="datetime-local" value={correctedTime} onChange={event=>setCorrectedTime(event.target.value)}/></label>
        {metadata?.notification?.preference.remind_at&&<><label>新的提醒时间<input type="datetime-local" value={correctedReminder} onChange={event=>setCorrectedReminder(event.target.value)}/></label>
          <p>接收对象保持原设置。提醒时间不能晚于新的计划执行时间。</p></>}
        <button type="button" className="dw-button" disabled={!correctedTime||Boolean(metadata?.notification?.preference.remind_at&&!correctedReminder)} onClick={()=>void run(async signal=>{
          if(!submissionKey.current)throw new Error('缺少原任务提交记录，请保留原任务。');
          const current=metadata?.notification?.preference.remind_at
            ?await correctRejectedAnfSchedule(scope,submissionKey.current,new Date(correctedTime).toISOString(),signal,new Date(correctedReminder).toISOString())
            :await correctRejectedAnfSchedule(scope,submissionKey.current,new Date(correctedTime).toISOString(),signal);
          if(!signal.aborted){setTask(current);setCorrectedTime('');setCorrectedReminder('');}
          await submit(signal);
        })}>确认修正原任务时间</button>
      </fieldset>}
      <div className="anf-review-task-actions">
      <button type="button" className="dw-button" disabled={busy||suspended} onClick={()=>void run(async signal=>{
        const current=await readAnfTask(scope,task.task_id,signal);if (!signal.aborted) setTask(current);await readFacts(current,signal);
      })}>刷新任务</button>
      {launchScope && <a className="dw-button" href={pilotLaunchUrl(launchScope)}>打开员工机执行复查</a>}
      {!metadataReady && !failedStep && <button type="button" className="dw-button" disabled={busy||suspended||!file} onClick={()=>void run(submit)}>核对任务设置</button>}
      {failedStep && <button type="button" className="dw-button" disabled={busy||suspended||!file} onClick={()=>void run(async signal=>{
        const journal=getPendingAnfSubmission(scope);
        if (!journal || journal.task_id!==task.task_id || journal.execution_id!==task.execution_id)
          throw new Error('原任务记录不符，请先核对原任务。');
        const renewed=await renewUnappliedAnfMetadata(scope,journal.key,failedStep,signal);
        if (!signal.aborted) {setMetadata(renewed);setFailedStep(undefined);}
        await submit(signal);
      })}>{failedStep.step==='name'?'重新登记任务名称':'重新登记任务提醒'}</button>}
      </div>
      {facts && <CollectionDetail task={facts} actorId={scope.employee_id}/>}
      <button type="button" className="dw-button" disabled={busy||suspended||!metadataReady} onClick={()=>void run(async ()=>{
        if(!submissionKey.current||!task.execution_id)throw new Error('原提交记录尚未核实，请保留原任务。');
        await archiveCompletedAnfSubmission(scope,{key:submissionKey.current,task_id:task.task_id,execution_id:task.execution_id});submissionKey.current=null;setPending(false);setTask(undefined);setFacts(undefined);setPreview(undefined);setInspection(undefined);setSelection(emptySelection());setFile(null);setMetadata(undefined);setMetadataReady(false);setFailedStep(undefined);
      })}>准备另一项复查</button>
    </section>}
  </section>;
}

function WorkbookProgress({canSelect}: {canSelect: boolean}) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = performance.now();
    const timer = window.setInterval(() => setSeconds(Math.floor((performance.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <div>
    <div role="status">{canSelect
      ? '原表正在归档，可以先选工作表、价格标记和筛选列。归档后即可读取筛选值。'
      : '正在上传或读取原表，请保持页面打开。'}</div>
    <progress aria-label="原表读取进度" style={{width:'100%'}}/>
    <small>已等待 {seconds} 秒</small>
  </div>;
}
