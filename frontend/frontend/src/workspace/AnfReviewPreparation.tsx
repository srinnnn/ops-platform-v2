import {verifyActivity} from '../api/anfPreflight';
import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {anfCanonical, anfMaxHeaderRow, describeAnfFile, prepareAnfWorkbook, inspectAnfWorkbook, filterAnfWorkbook, previewAnfWorkbook, readAnfTask,
  type AnfReadStage, type AnfScope, type AnfInspection, type AnfFilterValues, type AnfPreview, type AnfSelection,
  type AnfSheetFilter, type AnfTask} from '../api/anfReview';
import {startAnfSubmission, getPendingAnfSubmission, reconcileAnfSubmission, resumeAnfSubmission, archiveCompletedAnfSubmission,correctRejectedAnfSchedule, type AnfSubmission} from '../api/anfReviewSubmission';
import {readAnfTaskMetadata, prepareAnfTaskMetadata, confirmAnfTaskMetadata, renewUnappliedAnfMetadata, type AnfTaskMetadata} from '../api/anfReviewMetadata';
import {registerReviewStart,reviewComputers,type ReviewComputer} from '../api/anfReviewStart';
import {ApiError} from '../api/core';
import {openOperations,receiptOccupiesGate} from '../api/operations';
import {anfDispatchState} from '../api/anfReviewExpiry';
import {TaskStepNotApplied} from '../api/taskStepFailure';
import {readReviewCollection, type ReviewCollection} from '../api/reviewCollections';
import {CollectionDetail} from './AnfReviewCollectionDetail';
import {registerBrowserStart} from '../api/anfBrowserJobs';
import {checkBrowserPlugin} from './AnfBrowserComparison';
import {canLaunchManually} from './reviewStartStatus';
import {pilotLaunchUrl, pilotScope} from './pilotHandoff';
import type {NotificationPreference} from '../api/taskNotifications';
import {isAnfReviewPreset,type AnfReviewPreset} from './workflowTemplate';

const unrestricted = (sheet_name: string): AnfSheetFilter => ({sheet_name, price_flags: [], columns: []});
const columnLabel = (header: {letter: string; label: string}) => header.letter + ' · ' + header.label;
const emptySelection = (): AnfSelection => ({sheets:[],baseline_sheet:null,filters:[],product_source:'DATA_QUERY'});
const message = (cause: unknown) => cause instanceof Error ? cause.message : '暂时无法核对，请保留原任务后重试。';
const interrupted = '授权核对期间提交中断，结果待确认。请保留同一份原表，点击“核对并继续原任务”，不要重复创建。';
const beforeDispatch = '上次操作尚未确认，本次未派发。';
const afterDispatch = '任务已创建，设置尚未保存完整，请勿重复创建。';
function canRecoverSubmission(before:AnfSubmission, after:AnfSubmission) {
  if (after.execution_device!=='browser'||after.key!==before.key||after.task_id!==before.task_id||
      after.scheduled_for!==before.scheduled_for||after.freeze_rejected||
      anfCanonical(after.file)!==anfCanonical(before.file)||anfCanonical(after.preparation)!==anfCanonical(before.preparation)||
      anfCanonical(after.body)!==anfCanonical(before.body)) return false;
  // A second refresh can interrupt an already read-only lookup of the same dispatch.
  if (anfCanonical(before)===anfCanonical(after) && (
    after.phase==='DISPATCH_PENDING' && after.attempted.dispatch ||
    after.phase==='SCHEDULE_PENDING' && after.attempted.schedule ||
    after.phase==='FREEZE_PENDING' && after.attempted.create)) return true;
  return after.phase==='FREEZE_PENDING' && !before.attempted.create && after.attempted.create ||
    after.phase==='SCHEDULE_PENDING' && !before.attempted.schedule && after.attempted.schedule ||
    after.phase==='DISPATCH_PENDING' && !before.attempted.dispatch && after.attempted.dispatch;
}
type Props = {device?:'browser'|'computer'; scope: AnfScope; taskName: string; plannedTime: string | null; notification?: NotificationPreference;
  suspended?: boolean; onBack:()=>void; onDenied:(cause: unknown)=>void; onSubmitted?:()=>void;
  preset?:AnfReviewPreset;onSaveTemplate?:(preset:AnfReviewPreset)=>void};

export default function AnfReviewPreparation({device='computer',scope,taskName,plannedTime,notification,suspended=false,onBack,onDenied,onSubmitted,preset,onSaveTemplate}: Props) {
  const [file,setFile] = useState<File|null>(null);
  const [headerInput,setHeaderInput] = useState('');
  const headerRow = headerInput === '' ? undefined : Number(headerInput);
  const invalidRow = headerRow !== undefined && (!/^\d+$/.test(headerInput) || headerRow < 1 || headerRow > anfMaxHeaderRow);
  const [original,setOriginal] = useState<AnfInspection['preparation']>();
  const presetApplied = useRef(false);
  const [verified,setInspection] = useState<AnfInspection>();
  const [draftSheets,setDraftSheets] = useState<AnfInspection['sheets']>();
  const inspection = draftSheets ? {sheets:draftSheets, preparation:undefined} : verified;
  const [selection,setSelection] = useState<AnfSelection>(emptySelection);
  const [activity,setActivity] = useState('');
  const [preview,setPreview] = useState<AnfPreview>();
  const [usePlugin,setUsePlugin] = useState(false);
  const browser=device==='browser'||usePlugin;
  const unsupportedRange = device==='computer' && preview && (
    selection.filters.some(filter=>!filter.price_flags.length) || preview.sheets.some(sheet=>sheet.price_flags?.length===0));
  const unsupportedPeriod = device==='computer' && preview?.sheets.some(sheet=>sheet.periods?.some(group=>group.value.trim()));
  const pluginRequired = unsupportedRange || unsupportedPeriod;
  const computerWarning = !browser && pluginRequired
    ? '请在执行设备选择浏览器插件，员工机不支持' +
      [unsupportedPeriod && '核对促销生效时间', unsupportedRange && '在未选 Price Flag 时复查'].filter(Boolean).join('，也不支持') +
      '。切换后会保留原表和筛选条件。' : undefined;
  const [filterSheet,setFilterSheet] = useState('');
  const [filterColumn,setFilterColumn] = useState('');
  const [filterValues,setFilterValues] = useState<AnfFilterValues>();
  const [pickedValues,setPickedValues] = useState<string[]>([]);
  const [task,setTask] = useState<AnfTask>();
  const [facts,setFacts] = useState<ReviewCollection>();
  const [pending,setPending] = useState(false);
  const [recovery,setRecovery] = useState<'checking'|'active'|'queued'|'unknown'>();
  const [metadata,setMetadata] = useState<AnfTaskMetadata>();
  const [metadataReady,setMetadataReady] = useState(false);
  const submissionKey=useRef<string|null>(null);
  const originalInput=useRef<HTMLInputElement>(null);
  const [computers,setComputers]=useState<ReviewComputer[]>();
  const [selectedId,setSelectedId]=useState('');
  const [computerError,setComputerError]=useState(false);
  const [refresh,setRefresh]=useState(0);
  // Only the current confirmation creates this intent. Never hydrate it from a URL, template or journal.
  const intent=useRef<{scopeKey:string;key:string;taskId:string;computer:ReviewComputer;executionId?:string;registered?:boolean}|undefined>(undefined);
  const [registered,setRegistered]=useState(false);
  const [failedStep,setFailedStep] = useState<TaskStepNotApplied>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [correctedTime,setCorrectedTime]=useState('');
  const [correctedReminder,setCorrectedReminder]=useState('');
  const request = useRef<AbortController|null>(null);
  const readingWorkbook = useRef(false);
  const [readStage,setReadStage] = useState<ReadStep>('local');
  const waitingForReceipt = useRef(false);
  const browserSubmission = useRef<AbortController|null>(null);
  const permissionCheck = useRef<Promise<void>|null>(null);
  const scopeKey = JSON.stringify(scope);
  const autoRead = browser && !pending && !task;
  const [connected,setConnected]=useState<boolean>();
  useEffect(()=>{
    if(!autoRead || suspended)return;
    const controller=new AbortController();
    setConnected(undefined);
    checkBrowserPlugin(controller.signal).then(value=>{
      if(!controller.signal.aborted)setConnected(value);
    }).catch(()=>{if(!controller.signal.aborted)setConnected(false);});
    return ()=>controller.abort();
  },[autoRead,suspended,scopeKey]);
  const [simple, setSimple] = useState(false);
  useEffect(()=>{
    if(!preview?.preparation||pending||suspended||browser||pluginRequired)return;
    const controller=new AbortController();
    setComputers(undefined);setComputerError(false);setSelectedId('');
    reviewComputers(scope,controller.signal).then(items=>{
      if(controller.signal.aborted)return;
      const due=plannedTime?Date.parse(plannedTime):Date.now();
      const available=items.filter(item=>Date.parse(item.expires_at)>due);
      setComputers(available);
      if(available.length===1)setSelectedId(available[0].binding_id);
    }).catch(()=>{if(!controller.signal.aborted){setComputerError(true);setComputers([]);}});
    return ()=>controller.abort();
  },[scopeKey,preview,plannedTime,pending,suspended,refresh,browser,pluginRequired]);
  const selectedComputer=browser||pluginRequired ? undefined : computers?.find(item=>item.binding_id===selectedId);
  const unsupportedPreview=browser && preview && (preview.preparation?.original_state!=='VERIFIED' || !preview.preview_sha256)
    ? '中台未确认原表范围，无法交给插件执行。请重新读取原表并核实中台版本。' : computerWarning;
  const needsComputer=Boolean(!browser&&preview?.preparation&&!selectedComputer);
  const checkedScope=useRef<string|undefined>(undefined);
  useLayoutEffect(()=>{
    if(checkedScope.current===scopeKey || suspended)return;
    const controller=new AbortController();
    const {signal}=controller;
    const inspect=async()=>{
      try {
        const journal=getPendingAnfSubmission(scope);
        setPending(!!journal);
        submissionKey.current=journal?.key??null;
        setMetadata(undefined);
        setRecovery(undefined);
        if(journal){
          setRecovery('checking');
          const outcome=await reconcileAnfSubmission(scope,signal,journal.key);
          if(signal.aborted)return;
          const latest=getPendingAnfSubmission(scope,journal.key);
          if(outcome==='clear'&&!latest){
            submissionKey.current=null;
            setPending(false);
            setRecovery(undefined);
          }else{
            if(!latest || latest.key!==journal.key)throw new Error('原任务记录已更新，请返回任务设置后重新核对。');
            setRecovery(outcome==='clear'?'unknown':outcome);
          }
        }
      } catch(cause) {
        if(signal.aborted)return;
        setPending(true);setRecovery('unknown');setError(message(cause));
      }
      checkedScope.current=scopeKey;
    };
    void inspect();
    return ()=>controller.abort();
  },[scopeKey,suspended]);
  useLayoutEffect(()=>()=>request.current?.abort(),[scopeKey]);
  useLayoutEffect(()=>{
    if (!suspended || request.current?.signal.aborted) return;
    if (!waitingForReceipt.current && !browserSubmission.current && !readingWorkbook.current) {
      if (request.current) {
        request.current.abort();
        if (browser && submissionKey.current) setError(task
          ? '授权核对期间操作中断。请核对原任务的自动执行登记，不要重复创建。' : interrupted);
      }
      return;
    }
    if (!waitingForReceipt.current) browserSubmission.current?.abort();
    let resume!:()=>void;
    permissionCheck.current=new Promise<void>(resolve=>{resume=resolve;});
    return ()=>{permissionCheck.current=null;resume();};
  },[suspended,scopeKey]);

  async function awaitPermission(signal:AbortSignal) {
    while(permissionCheck.current) await permissionCheck.current;
    signal.throwIfAborted();
  }

  async function waitForReceipt<T>(receipt:Promise<T>,signal:AbortSignal) {
    waitingForReceipt.current=true;
    try {
      const value=await receipt;
      await awaitPermission(signal);
      return value;
    } finally {waitingForReceipt.current=false;}
  }

  async function finishSubmission(source:File, journal:AnfSubmission, signal:AbortSignal):Promise<AnfTask> {
    const resume=(current:AbortSignal,recoveringFreeze?:AnfSubmission,explicit=false)=>resumeAnfSubmission(
      scope,source,current,journal.key,receipt=>waitForReceipt(receipt,current),recoveringFreeze,explicit);
    if (journal.execution_device!=='browser'||!journal.task_id||!journal.preparation) return resume(signal);
    let previous=journal;
    for (;;) {
      const attempt=new AbortController();
      browserSubmission.current=attempt;
      try {
        const recoveringFreeze=previous!==journal && previous.phase==='FREEZE_PENDING' ? previous : undefined;
        const result=await resume(AbortSignal.any([signal,attempt.signal]),recoveringFreeze,previous===journal);
        while (permissionCheck.current) await permissionCheck.current;
        signal.throwIfAborted();
        return result;
      } catch (cause) {
        signal.throwIfAborted();
        if (!attempt.signal.aborted) {
          if (previous!==journal && cause instanceof ApiError && cause.outcome==='UNKNOWN' && cause.status===0)
            throw new Error(interrupted);
          throw cause;
        }
        if (!(cause instanceof DOMException && cause.name==='AbortError' ||
              cause instanceof ApiError && cause.outcome==='UNKNOWN' && (cause.status===0||cause.status===200))) throw cause;
        while (permissionCheck.current) await permissionCheck.current;
        signal.throwIfAborted();
        const latest=getPendingAnfSubmission(scope,journal.key);
        if (!latest || !canRecoverSubmission(previous,latest)) throw new Error(interrupted);
        previous=latest;
      } finally {browserSubmission.current=null;}
    }
  }

  async function run(operation:(signal:AbortSignal)=>Promise<void>, step?:ReadStep) {
    if (request.current || suspended) return;
    const controller = new AbortController(); request.current=controller;readingWorkbook.current=Boolean(step);if(step)setReadStage(step);setBusy(true);setError('');
    try {await operation(controller.signal);}
    catch(cause) {
      if (!controller.signal.aborted) {
        if(cause instanceof TaskStepNotApplied)setFailedStep(cause);
        setError(cause instanceof ApiError && cause.code==='OPERATION_GATE_OCCUPIED' ? afterDispatch : message(cause));
        onDenied(cause);
      }
    }
    finally {if (request.current===controller) {request.current=null;readingWorkbook.current=false;setBusy(false);}}
  }
  async function readOriginal(source: File, signal: AbortSignal, saved?: AnfInspection['preparation'], automatic=autoRead) {
    if (invalidRow) return;
    setPreview(undefined);
    setSimple(false);
    try {
      const initial = saved ? undefined : await prepareAnfWorkbook(scope,source,signal,sheets=>{
        if (!signal.aborted && !preset && !verified && !automatic && headerRow === undefined) setDraftSheets(sheets);
      },stage=>{if (!signal.aborted) setReadStage(stage);},()=>awaitPermission(signal)).catch(cause=>{
        if (cause instanceof ApiError && (cause.status===0 || cause.code==='ORIGINAL_RECEIPT_PENDING' || cause.status>=500))
          throw new Error('尚未确认中台是否收到原表。请保留文件，稍后点击“读取原表”，系统会先查回原记录。');
        throw cause;
      });
      signal.throwIfAborted();
      if (initial) setOriginal(initial.preparation);
      let result = initial;
      if (!result || headerRow !== undefined) {
        const ref = saved ?? initial?.preparation;
        if (!ref) throw new Error('尚未确认原表归档，无法按指定表头行读取。请先核对原表记录。');
        setReadStage('inspecting');
        result = await inspectAnfWorkbook(scope,source,signal,ref,headerRow);
      }
      signal.throwIfAborted();
      setInspection(result);
      if (preset && !presetApplied.current) {
        applyPreset(result);
        presetApplied.current=true;
      }
      const [sheet] = result.sheets;
      if (!automatic || preset || result.sheets.length !== 1 || !sheet.valid ||
          sheet.price_flag_options.length > 1 || !result.preparation) return;
      const defaults: AnfSelection = {...emptySelection(), sheets:[sheet.name], filters:[unrestricted(sheet.name)]};
      setSelection(defaults);
      setReadStage('preview');
      const checked = await previewAnfWorkbook(scope,source,defaults,signal,result.preparation,headerRow);
      signal.throwIfAborted();
      setPreview(checked);
      setSimple(true);
    } catch (cause) {
      if (!signal.aborted && !verified) {
        changed(emptySelection());setFilterSheet('');setFilterColumn('');
      }
      throw cause;
    } finally {
      if (!signal.aborted) setDraftSheets(undefined);
    }
  }
  function changed(next:AnfSelection) {setSelection(next);setPreview(undefined);setFilterValues(undefined);setPickedValues([]);}
  function resetRange() {
    setInspection(undefined);setDraftSheets(undefined);setSimple(false);setError('');
    changed(emptySelection());setFilterSheet('');setFilterColumn('');
  }
  function chooseOriginal(selected:File|null) {
    setFile(null);setOriginal(undefined);presetApplied.current=false;
    resetRange();
    if (!selected) return;
    let previous:AnfSubmission|null;
    try {previous=getPendingAnfSubmission(scope);}
    catch (cause) {setError(message(cause));return;}
    if (!previous && !pending) {
      setFile(selected);
      if (autoRead && !invalidRow) void run(signal=>readOriginal(selected,signal),'local');
      else void describeAnfFile(selected).catch(()=>{});
      return;
    }
    void run(async signal=>{
      const source=await describeAnfFile(selected);
      signal.throwIfAborted();
      let match=getPendingAnfSubmission(scope,source);
      if (match && (match.key!==submissionKey.current || match.execution_id)) {
        const state=await reconcileAnfSubmission(scope,signal,match.key);
        signal.throwIfAborted();
        match=getPendingAnfSubmission(scope,source);
        if (match && state==='active') {
          if (originalInput.current) originalInput.current.value='';
          setError('原任务已提交，请在执行记录查看进度。其他活动可选择新表。');
          return;
        }
        if (match && state!=='clear') setRecovery(state);
      }
      if (match && match.file.size!==source.size) throw new Error('无法确认原表内容，请重新选择文件。');
      if (match?.key!==submissionKey.current) intent.current=undefined;
      submissionKey.current=match?.key??null;
      setPending(Boolean(match));
      setMetadata(match?readAnfTaskMetadata(scope,match.key)??undefined:undefined);
      setFailedStep(undefined);setRegistered(false);setMetadataReady(false);setFacts(undefined);
      if (match) {
        setFile(match.file.name===source.name?selected:new File([selected],match.file.name,{type:selected.type}));
        return;
      }
      setRecovery(undefined);setFile(selected);setActivity('');setUsePlugin(false);
      if (device==='browser'&&!invalidRow) await readOriginal(selected,signal,undefined,true);
    },'local');
  }
  function sheetFilter(name:string):AnfSheetFilter {
    return selection.filters.find(item=>item.sheet_name===name) ?? unrestricted(name);
  }
  function replaceFilter(value:AnfSheetFilter) {
    changed({...selection,filters:[...selection.filters.filter(item=>item.sheet_name!==value.sheet_name),value]});
  }
  function chooseSheet(name:string,checked:boolean) {
    changed({...selection,sheets:checked?[...selection.sheets,name]:selection.sheets.filter(item=>item!==name),
      filters:[...selection.filters.filter(item=>item.sheet_name!==name),...(checked?[unrestricted(name)]:[])],
      baseline_sheet:selection.baseline_sheet===name?null:selection.baseline_sheet});
    setFilterSheet('');setFilterColumn('');
  }
  async function readFacts(current:AnfTask,signal:AbortSignal) {
    const projected = await readReviewCollection({actorId:scope.employee_id,brandId:scope.brand_id,view:'employee'},current.task_id,signal);
    signal.throwIfAborted();
    if(projected.execution_id!==current.execution_id||projected.task_id!==current.task_id||
      projected.brand_id!==scope.brand_id||projected.application_id!==scope.application_id||projected.employee_id!==scope.employee_id)
      throw new Error('任务与执行记录尚未核实，请保留原任务。');
    setFacts(projected);
  }
  const validSheets = inspection?.sheets.filter(sheet=>sheet.valid) ?? [];
  const skippedSheets = inspection?.sheets.filter(sheet=>!sheet.valid) ?? [];
  const selectedSheet = validSheets.find(sheet=>sheet.name===filterSheet);
  const filter = sheetFilter(filterSheet);
  const chosen = selectedSheet?.headers.find(column=>String(column.index)===filterColumn);
  const frozen = (busy && !draftSheets) || suspended || pending;
  const launchScope = task?.execution_device!=='browser' && !busy && !suspended && !registered && !intent.current && task?.state==='QUEUED' && metadataReady &&
    facts && facts.execution_id===task.execution_id && canLaunchManually(facts)
    ? pilotScope(scope.brand_id,scope.application_id,task.task_id) : null;
  const configuredSheets = [...selection.sheets,...(selection.baseline_sheet?[selection.baseline_sheet]:[])];

  function applyPreset(result:AnfInspection) {
    if(!preset)return;
    if(!isAnfReviewPreset(preset))throw new Error('模板参数不完整，请回到我的工作流核对。');
    const parameters=preset.parameters,names=[...parameters.sheets,...(parameters.baseline_sheet?[parameters.baseline_sheet]:[])];
    // Legacy presets omitted the filter when relying on the former RL default.
    const filters = [...parameters.filters];
    for (const name of names) {
      if (filters.some(filter => filter.sheet_name === name)) continue;
      const sheet = result.sheets.find(sheet => sheet.name === name);
      filters.push(sheet?.has_price_flag === false ? unrestricted(name) : {sheet_name:name,price_flags:['RL'],columns:[]});
    }
    if(names.some(name=>!result.sheets.some(sheet=>sheet.name===name&&sheet.valid))||
      filters.some(filter=>filter.price_flags.some(flag=>!result.sheets.find(sheet=>sheet.name===filter.sheet_name)?.price_flag_options.some(option=>option.value===flag)))||
      preset.column_headers.some(header=>!result.sheets.find(sheet=>sheet.name===header.sheet_name)?.headers.some(column=>column.index===header.column_index&&column.label===header.label)))
      throw new Error('模板的工作表、标记或筛选列与本次原表不一致，请重新核对配置。');
    const {activity_id,...originalSelection}=structuredClone({...parameters,filters});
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

  async function checkBeforeDispatch(signal:AbortSignal, plugin=browser) {
    const receipts=await waitForReceipt(openOperations(scope.employee_id,signal),signal).catch(cause=>{
      signal.throwIfAborted();
      if (cause instanceof ApiError && (cause.status===401 || cause.status===403)) throw cause;
      throw new Error('暂时无法核对上次操作，本次未派发。请保留原表，稍后再试。');
    });
    // Core locks and verifies the live grant again in the transaction that saves the task.
    if (receipts.some(row=>receiptOccupiesGate(row) && !(plugin && row.operation_type==='employee.grant.create' &&
      row.state==='COMMITTED' && row.acknowledgement_state==='UNACKNOWLEDGED' &&
      row.available_acknowledgement_mode==='OBJECT_VERIFIED' && row.result_ref?.type==='grant' &&
      Boolean(row.result_ref.employee_id)))) throw new Error(beforeDispatch);
    if ((getPendingAnfSubmission(scope,submissionKey.current)?.key??null)!==submissionKey.current)
      throw new Error('原提交记录已在其他页面变化，请回原任务核对。');
  }

  async function submit(signal:AbortSignal) {
    if (!file) throw new Error('请选择本次任务使用的同一份原表。');
    let journal = getPendingAnfSubmission(scope,submissionKey.current);
    if((journal?.key??null)!==submissionKey.current)throw new Error('原提交记录已在其他页面变化，请回原任务核对。');
    const resuming=journal && (journal.execution_id || journal.attempted.dispatch || journal.attempted.schedule);
    // Recover an existing dispatch through its original receipt, even if it occupies the gate.
    if (!resuming) {
      const plugin=journal ? journal.execution_device==='browser' : browser;
      await checkBeforeDispatch(signal,plugin);
      if (plugin) {
        await verifyActivity(scope,journal?.body.parameters.activity_id??activity,signal);
        await awaitPermission(signal);
        signal.throwIfAborted();
      }
    }
    if (!journal) {
      if (!preview || invalidRow || preview.header_row !== headerRow || !/^P[0-9]+$/.test(activity))
        throw new Error('请先核对活动编号和原表范围。');
      if(unsupportedPreview) throw new Error(unsupportedPreview);
      if(needsComputer||selectedComputer&&Date.parse(selectedComputer.expires_at)<=Date.now())
        throw new Error('请刷新执行电脑列表并核对本次执行电脑。');
      const parameters={...selection,activity_id:activity};
      const due=plannedTime ? new Date(plannedTime).toISOString() : undefined;
      journal=await startAnfSubmission(scope,file,parameters,due,preview,browser?'browser':undefined,signal);
      submissionKey.current=journal.key;
      if(!browser&&preview.preparation&&selectedComputer){
        if(preview.preparation.task_id!==journal.task_id||preview.preparation.key!==journal.key)
          throw new Error('原表与任务记录不符，请返回原任务核对。');
        intent.current={scopeKey,key:journal.key,taskId:journal.task_id,computer:selectedComputer};
      }
    }
    setPending(true);
    let settings=readAnfTaskMetadata(scope,journal.key);
    if (!settings) {
      if (journal.attempted.create) throw new Error('缺少首次确认的任务设置，请保留原记录并核对我的操作。');
      settings=await prepareAnfTaskMetadata(scope,journal.key,taskName,notification);
    }
    if (!signal.aborted) setMetadata(settings);
    const submittedDevice=journal.execution_device;
    const current = await finishSubmission(file,journal,signal).catch(cause=>{
      if(cause instanceof ApiError && cause.code==='OPERATION_GATE_OCCUPIED') throw new Error(beforeDispatch);
      if(cause instanceof ApiError && cause.code==='BROWSER_SETUP_REQUIRED')
        throw new Error('当前页面未能提交任务设置。请刷新中台并更新插件，再从原任务继续。');
      if(submittedDevice==='browser' && cause instanceof ApiError &&
        (cause.code==='INVALID_RESPONSE' || cause.status===400 || cause.status===422)){
        throw new Error('中台未确认浏览器插件执行。请核对原任务和中台版本，不要重复创建。');
      }
      throw cause;
    });
    if (current.execution_device!==submittedDevice)
      throw new Error('原任务的执行设备不一致，请核对原任务，不要重复创建。');
    if (resuming && current.state==='QUEUED' && current.execution_id) {
      const state=await anfDispatchState(scope,current.task_id,current.execution_id,signal);
      signal.throwIfAborted();
      if (state==='UNKNOWN') throw new Error('尚未确认原任务的执行状态，已保留原记录。请稍后核对原任务。');
      if (state==='EXPIRED') {
        await archiveCompletedAnfSubmission(scope,{key:journal.key,task_id:current.task_id,execution_id:current.execution_id});
        signal.throwIfAborted();
        submissionKey.current=null;intent.current=undefined;
        setPending(false);setRecovery(undefined);setMetadata(undefined);setTask(undefined);
        if (originalInput.current) originalInput.current.value='';
        resetRange();setFile(null);setOriginal(undefined);setHeaderInput('');setUsePlugin(false);presetApplied.current=false;
        throw new Error('原任务已过期，未重新执行。请选择原表创建新任务。');
      }
    }
    signal.throwIfAborted();
    if (!signal.aborted) setTask(current);
    if (!current.execution_id) throw new Error(current.schedule_rejection?'原排期未生效，请修正原任务的计划时间。':'尚未查到原任务的执行记录，请保留原任务。');
    const browserTask=current.execution_device==='browser';
    if(browserTask){
      const originalKey=journal.key;
      const requireOriginal=async()=>{
        await awaitPermission(signal);
        const latest=getPendingAnfSubmission(scope,originalKey);
        if(intent.current || latest?.key!==originalKey || latest.execution_device!=='browser' ||
          latest.task_id!==current.task_id || latest.execution_id!==current.execution_id)
          throw new Error('原任务记录已变化，请回到原任务核对。');
      };
      await requireOriginal();
      if(['FAILED','CANCELLED','COMPLETED','INCOMPLETE','SUCCEEDED','BLOCKED'].includes(current.state)){
        await archiveCompletedAnfSubmission(scope,{key:originalKey,task_id:current.task_id,execution_id:current.execution_id});
        signal.throwIfAborted();
        submissionKey.current=null;
        setPending(false);setTask(undefined);setMetadata(undefined);
        if (originalInput.current) originalInput.current.value='';
        resetRange();setFile(null);setOriginal(undefined);setHeaderInput('');setUsePlugin(false);presetApplied.current=false;
        throw new Error('原任务已结束，未重复提交。请在执行记录查看结果。');
      }
      if(current.browser_handoff==='pending') throw new Error('插件登记仍待核实，请在原任务继续核对，不要重新创建。');
      if(current.browser_handoff!=='registered' && current.state!=='QUEUED' && current.state!=='SCHEDULED')
        throw new Error('原任务状态已变化，请在执行记录查看进度，不要重复提交。');
      // A refresh may happen between the operation lookup and a write. Keep the original
      // receipt in flight, but wait for the same authorized scope before each new write.
      if(current.browser_handoff!=='registered')
        await waitForReceipt(confirmAnfTaskMetadata(scope,originalKey,current.execution_id,signal,requireOriginal),signal);
    } else {
      await confirmAnfTaskMetadata(scope,journal.key,current.execution_id,signal);
    }
    await waitForReceipt(readFacts(current,signal),signal);
    signal.throwIfAborted();
    const confirmed=intent.current;
    if(browserTask){
      const latest=getPendingAnfSubmission(scope,journal.key);
      if(confirmed||!latest||latest.key!==journal.key||latest.execution_device!=='browser'||latest.task_id!==current.task_id||latest.execution_id!==current.execution_id)
        throw new Error('原任务记录已变化，请回到原任务核对。');
      try {
        if(current.browser_handoff!=='registered')
          await waitForReceipt(registerBrowserStart(scope,current,settings.name.display_name,signal),signal);
      } catch(cause) {
        signal.throwIfAborted();
        if(cause instanceof ApiError && ![401,403].includes(cause.status))
          throw new Error('任务已创建，插件执行登记待确认。请核对原任务的自动执行登记，不要重复创建。');
        throw cause;
      }
      signal.throwIfAborted();
      setRegistered(true);
    } else if(confirmed&&!confirmed.registered){
      const latest=getPendingAnfSubmission(scope,journal.key);
      if(confirmed.scopeKey!==scopeKey||confirmed.key!==journal.key||confirmed.taskId!==current.task_id||
        latest?.key!==journal.key||latest.task_id!==current.task_id||latest.execution_id!==current.execution_id||
        confirmed.executionId&&confirmed.executionId!==current.execution_id)
        throw new Error('原任务记录已变化，请回到原任务核对。');
      confirmed.executionId=current.execution_id;
      try{
        await registerReviewStart(scope,confirmed.computer,current,signal);
      }catch(cause){
        signal.throwIfAborted();
        if(cause instanceof ApiError&&cause.code==='REVIEW_START_OUTSIDE_LOGIN'){
          intent.current=undefined;setMetadataReady(true);
          throw new Error('任务已创建，自动执行未登记。'+cause.message);
        }
        if(cause instanceof ApiError&&cause.code==='REVIEW_DEVICE_OFFLINE')
          throw new Error('任务已创建，执行电脑已离线。请在原电脑开启员工机后台运行，再核对自动执行登记。');
        if(cause instanceof ApiError && ['REVIEW_START_CONFLICT','REVIEW_TASK_NOT_QUEUED'].includes(cause.code)){
          setFacts(undefined);setMetadataReady(true);
          await readFacts(current,signal);
          throw new Error('这笔任务已有授权或执行状态已变化。请查看原任务进度，无需重复登记。');
        }
        if(cause instanceof ApiError&&cause.outcome==='NOT_APPLIED'){
          intent.current=undefined;setMetadataReady(true);
          setFacts(undefined);
          await readFacts(current,signal);
          throw new Error('任务已创建，指定电脑未能接收。请根据下方执行状态继续。');
        }
        throw new Error('任务已创建，自动执行登记结果待确认。请核对原电脑的登记结果，不要重新创建任务。');
      }
      signal.throwIfAborted();
      confirmed.registered=true;setRegistered(true);
      setFacts(value=>value?.start_status==='MANUAL'?{...value,start_status:'AUTO'}:value);
    }
    setMetadataReady(true);
    if(onSubmitted&&(browserTask||confirmed||preview&&!preview.preparation)){
      await archiveCompletedAnfSubmission(scope,{key:journal.key,task_id:current.task_id,execution_id:current.execution_id});
      if(!signal.aborted)onSubmitted();
    }
  }
  return <section className="anf-review-preparation" aria-label="AF和HCO复查准备">
    <header className="dw-home-section-heading"><h3>{scope.brand_id==='e4df136a99874a164cf5910e8f8921c9'?'AF':'HCO'} 活动复查</h3>
      <button type="button" className="dw-button" disabled={busy} onClick={onBack}>返回任务设置</button></header>
    <p>{metadata?.name.display_name??taskName}</p>
    {autoRead && <p className="task-create-note" role="status">
      {connected===undefined?'正在检查浏览器插件…':connected?'浏览器插件已连接。':<>
        暂未连接浏览器插件，登记成功后才能接单。请启用或<a className="dw-text-link" href="/downloads" target="_blank" rel="noopener noreferrer">下载浏览器插件</a>，再刷新中台和 Pioneer 工作台。
      </>}
      {plannedTime?<span>计划执行时间（北京时间）{new Date(plannedTime).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}。请在计划时间前登录中台和 Pioneer，并保持工作台打开。</span>:'请保持中台和 Pioneer 工作台打开并登录。'}
    </p>}
    {pending && !task && recovery && !busy && !error && <p role="status">{recovery==='checking'?'正在核对上次提交的任务…':
      recovery==='active'?'原任务已提交，请在执行记录查看进度，无需再次上传原表。':
      recovery==='queued'?'中台已有原任务，执行登记待核实。请选择原表继续原任务，其他活动可选择新表。':
      file?'已识别原表，请核对原任务。':'上次提交结果待确认。选择原表可核对原任务，选择新表可准备新任务。'}</p>}
    {recovery!=='active'&&recovery!=='checking'&&<>
    <fieldset disabled={busy||suspended||Boolean(task)} className="anf-review-file">
      <legend>复查原表</legend>
      <div className={pending ? 'dw-task-scope' : 'dw-task-scope task-create-scope'}><label>Excel 原表<input ref={originalInput} type="file" accept=".xlsx" onChange={event=>{
        chooseOriginal(event.target.files?.[0]??null);
      }}/></label>
        {!pending && <label>表头行（选填）<input aria-label="表头行" inputMode="numeric" placeholder="自动识别"
          value={headerInput} aria-invalid={invalidRow} onChange={event=>{
            setHeaderInput(event.target.value);resetRange();
          }}/></label>}
      </div>
      {!pending && invalidRow && <p role="alert">表头行请输入 1 到 1048576 的整数，留空可自动识别。</p>}
      {!pending && (!autoRead || file && !inspection && !busy) &&
        <button type="button" className="dw-button" disabled={!file||invalidRow}
          onClick={()=>{if (file) void run(signal=>readOriginal(file,signal,original),original?'inspecting':'local');}}>读取原表</button>}
    </fieldset>
    {busy && readingWorkbook.current && <WorkbookProgress stage={readStage} canSelect={Boolean(draftSheets)}/>}
    {autoRead && simple && <div className="dw-task-scope">
      <label>活动编号<input value={activity} disabled={busy||suspended}
        onChange={event=>setActivity(event.target.value.trim().toUpperCase())}
        placeholder="P 开头的活动编号" required pattern="P[0-9]+" maxLength={80}/></label>
      <span>已选 {selection.sheets[0]} · 本品牌全部商品</span>
      <button type="button" className="dw-button" disabled={busy||suspended}
        onClick={()=>{setSimple(false);setPreview(undefined);}}>调整原表范围</button>
    </div>}
    {!pending && inspection && !validSheets.length && <p role="alert">
      未找到可复查的工作表。请核对表头行，同一行需有 Brand 和商品编号（也可写商品编码或 KIC）。
    </p>}
    {!pending && !simple && skippedSheets.length > 0 && <details>
      <summary>已跳过 {skippedSheets.length} 张工作表</summary>
      {skippedSheets.map(sheet=><p key={sheet.name}>{sheet.name}：{sheet.error??'表头不符合复查要求'}</p>)}
    </details>}
    {!pending && inspection && !simple && validSheets.length > 0 && <fieldset disabled={frozen} className="anf-review-fields">
      <legend>复查范围</legend>
      <div className="dw-task-scope"><label>活动编号<input value={activity} onChange={event=>{setActivity(event.target.value.trim());setPreview(undefined);}} placeholder="P 开头的活动编号" required pattern="P[0-9]+" maxLength={80}/></label>
        <label>商品来源<select value={selection.product_source} onChange={event=>changed({...selection,product_source:event.target.value as AnfSelection['product_source']})}>
          <option value="DATA_QUERY">数据查询</option><option value="PAGE">活动商品页面</option></select></label></div>
      <fieldset><legend>复查工作表</legend>{validSheets.map(sheet=><label key={sheet.name} className="task-create-check">
        <input type="checkbox" checked={selection.sheets.includes(sheet.name)} onChange={event=>chooseSheet(sheet.name,event.target.checked)}/>{sheet.name}
      </label>)}</fieldset>
      <div className="dw-task-scope"><label>累计基准<select value={selection.baseline_sheet??''} onChange={event=>{
        const name=event.target.value, basis=validSheets.find(sheet=>sheet.name===name);
        changed({...selection,baseline_sheet:name||null,filters:[...selection.filters.filter(item=>selection.sheets.includes(item.sheet_name)),
          ...(basis?[unrestricted(name)]:[])]});
        setFilterSheet('');setFilterColumn('');
      }}>
        <option value="">不使用累计基准</option>{validSheets.filter(sheet=>!selection.sheets.includes(sheet.name)).map(sheet=><option key={sheet.name} value={sheet.name}>{sheet.name}</option>)}</select></label></div>
      {configuredSheets.map(name=>{
        const sheet = validSheets.find(item=>item.name===name)!;
        const configured = sheetFilter(name);
        return <div key={name}>{sheet.price_flag_options.length > 0 && <fieldset><legend>{name} · Price Flag（可多选，留空不限）</legend>
          {sheet.price_flag_options.map(option=><label key={option.value} className="task-create-check"><input type="checkbox" checked={configured.price_flags.includes(option.value)}
            onChange={event=>replaceFilter({...configured,price_flags:event.target.checked?[...configured.price_flags,option.value]:configured.price_flags.filter(value=>value!==option.value)})}/>{option.value}（{option.count}）</label>)}</fieldset>}
          {configured.columns.length>0 && <ul>{configured.columns.map(column=>{
            const header = sheet.headers.find(header=>header.index===column.column_index);
            return <li key={column.column_index}>
              {name} · {header && columnLabel(header)} · {column.values.length} 个筛选值
              <button type="button" className="dw-button" onClick={()=>replaceFilter({...configured,columns:configured.columns.filter(value=>value.column_index!==column.column_index)})}>移除筛选</button>
            </li>;
          })}</ul>}
        </div>;
      })}
      {selection.sheets.length>0 && <details><summary>添加列筛选</summary>
        <div className="dw-task-scope"><label>工作表<select value={filterSheet} onChange={event=>{setFilterSheet(event.target.value);setFilterColumn('');setFilterValues(undefined);setPickedValues([]);}}>
          <option value="">请选择工作表</option>{configuredSheets.map(name=><option key={name} value={name}>{name}</option>)}</select></label>
          <label>筛选列<select value={filterColumn} onChange={event=>{setFilterColumn(event.target.value);setFilterValues(undefined);setPickedValues([]);}}>
            <option value="">请选择列</option>{selectedSheet?.headers.filter(column=>column.index!==selectedSheet.fields.brand&&column.index!==selectedSheet.fields.flag&&
              !filter.columns.some(value=>value.column_index===column.index)).map(column=><option key={column.index} value={column.index}>{columnLabel(column)}</option>)}</select></label></div>
        <button type="button" className="dw-button" disabled={busy||!chosen||!file} onClick={()=>void run(async signal=>{
          if (!file || !chosen) return;
          const result = await filterAnfWorkbook(scope,file,{...filter,column_index:chosen.index},signal,inspection.preparation,headerRow);
          if (!signal.aborted) {setFilterValues(result);setPickedValues([]);}
        },'values')}>读取可选值</button>
        {filterValues && <><div className="dw-task-scope"><label>筛选值<select multiple aria-label="原表筛选值" value={pickedValues}
          onChange={event=>setPickedValues([...event.target.selectedOptions].map(option=>option.value))}>
          {filterValues.values.map(value=><option key={value.key} value={value.key}>{value.label}（{value.count}）</option>)}</select></label></div>
          <button type="button" className="dw-button" disabled={!pickedValues.length||!chosen} onClick={()=>{
            if (chosen) {
              replaceFilter({...filter,columns:[...filter.columns,{column_index:chosen.index,values:pickedValues}]});
              setFilterColumn('');
            }
          }}>应用筛选</button></>}
      </details>}
      <button type="button" className="dw-button" disabled={busy||!file||!selection.sheets.length} onClick={()=>void run(async signal=>{
        if (!file) return;
        setPreview(undefined);
        const result = await previewAnfWorkbook(scope,file,selection,signal,inspection.preparation,headerRow);
        if (!signal.aborted) setPreview(result);
      },'preview')}>核对原表范围</button>
    </fieldset>}
    {preview && <section aria-label="原表范围预览">
      {preview.sheets.map(sheet=><div key={sheet.sheet_name} className="anf-scope-preview">
        <strong>{sheet.sheet_name}{sheet.is_baseline && '（累计基准）'} · 本次范围去重后 {sheet.unique_count.toLocaleString('zh-CN')} 款商品</strong>
        <div>全表 {sheet.data_rows.toLocaleString('zh-CN')} 行
          {sheet.brand_rows !== undefined && <> · 本品牌 {sheet.brand_rows.toLocaleString('zh-CN')} 行</>}
          {' · '}本次范围 {sheet.matched_rows.toLocaleString('zh-CN')} 行</div>
        {!!sheet.periods?.length && <>
          <div>促销生效时间{sheet.periods.reduce((sum,row)=>sum+row.count,0) > sheet.unique_count && '（同款跨时段分别计数）'}</div>
          <ul aria-label={sheet.sheet_name + ' 促销生效时间'}>{sheet.periods.map(period=>
            <li key={period.value}>{period.value || '未填写'} · {period.count.toLocaleString('zh-CN')} 款</li>)}</ul>
        </>}
      </div>)}
      {preview.additive_checked && <p>累计新增口径已核对。</p>}
    </section>}
    {device==='computer' && preview && !pending && (pluginRequired||usePlugin) && <fieldset className="task-create-modes" disabled={busy||suspended}>
      <legend>执行设备</legend>
      <label><input type="radio" name="anfDevice" checked={browser} onChange={()=>setUsePlugin(true)}/>浏览器插件</label>
      <label><input type="radio" name="anfDevice" checked={!browser} onChange={()=>{setUsePlugin(false);setSimple(false);}}/>员工机</label>
    </fieldset>}
    {!browser&&!pluginRequired&&preview?.preparation&&!pending&&<fieldset className="anf-review-fields" disabled={busy||suspended}>
      <legend>员工机执行</legend>
      {!computers?<p role="status">正在核对本人已绑定的电脑…</p>:<>
        {computers.length>1&&<label>选择执行电脑<select value={selectedId} onChange={event=>setSelectedId(event.target.value)}>
          <option value="">请选择本次执行电脑</option>
          {computers.map(item=><option key={item.binding_id} value={item.binding_id}>{item.device_name}（{item.binding_id.slice(-6)}）</option>)}
        </select></label>}
        {computers.length===1&&<strong>{computers[0].device_name}</strong>}
        {computers.length?<p>确认创建后，仅本次任务将在指定电脑{plannedTime?'到点':'立即'}自动执行。请等到自动执行登记成功后再关闭网页，并保持员工机运行。</p>:
          <p>{computerError?'暂时无法核对执行电脑。':'暂无可在执行时使用的在线电脑。'}请在已绑定的电脑打开员工机，确认已连接并刷新电脑列表。选定电脑后才能创建任务，原表已保留。</p>}
        <button type="button" className="dw-button" onClick={()=>{setComputers(undefined);setRefresh(value=>value+1);}}>刷新电脑列表</button>
      </>}
    </fieldset>}
    {unsupportedPreview && <p role="alert">{unsupportedPreview}</p>}
    {error && <p role="alert">{error}{(error===beforeDispatch || error===afterDispatch) &&
      <>请先到“<a className="dw-text-link" href="/operations" target="_blank" rel="noopener noreferrer">我的操作</a>”核对，处理后回到此处继续。</>}</p>}
    {busy && !readingWorkbook.current && <p role="status">{(browser||intent.current)&&!registered?'正在核对任务并登记自动执行，请勿关闭网页。':'正在核对原表或原任务…'}</p>}
    {!task && <footer className="task-create-actions">{onSaveTemplate&&preview&&!pending&&<button type="button" className="dw-button" disabled={busy||suspended} onClick={saveTemplate}>保存为模板</button>}
      <button type="button" className="dw-button anf-review-submit" disabled={busy||suspended||!file||
      (!pending&&(Boolean(unsupportedPreview)||needsComputer||!preview||!/^P[0-9]+$/.test(activity)))} onClick={()=>void run(submit)}>{pending?'核对并继续原任务':'确认原表并创建任务'}</button></footer>}
    </>}
    {task && <section aria-label="本次复查任务">{!facts&&<h4>{metadata?.name.display_name??taskName}</h4>}
      {task.schedule_rejection&&<fieldset disabled={busy||suspended} className="anf-review-fields"><legend>修正计划时间</legend>
        <p>原计划未生效，修改时间后仍使用本任务，不会改为立即执行。</p>
        <label>新的计划时间<input type="datetime-local" value={correctedTime} onChange={event=>setCorrectedTime(event.target.value)}/></label>
        {metadata?.notification?.preference.remind_at&&<><label>新的提醒时间<input type="datetime-local" value={correctedReminder} onChange={event=>setCorrectedReminder(event.target.value)}/></label>
          <p>接收对象保持原设置。提醒时间不能晚于新的计划执行时间。</p></>}
        <button type="button" className="dw-button" disabled={!correctedTime||Boolean(metadata?.notification?.preference.remind_at&&!correctedReminder)} onClick={()=>void run(async signal=>{
          if(!submissionKey.current)throw new Error('缺少原任务提交记录，请保留原任务。');
          await checkBeforeDispatch(signal,task.execution_device==='browser');
          if(task.execution_device==='browser')await verifyActivity(scope,task.parameters.activity_id,signal);
          const current=metadata?.notification?.preference.remind_at
            ?await correctRejectedAnfSchedule(scope,submissionKey.current,new Date(correctedTime).toISOString(),signal,new Date(correctedReminder).toISOString())
            :await correctRejectedAnfSchedule(scope,submissionKey.current,new Date(correctedTime).toISOString(),signal);
          if(!signal.aborted){setTask(current);setCorrectedTime('');setCorrectedReminder('');}
          await submit(signal);
        })}>确认修正原任务时间</button>
      </fieldset>}
      <div className="anf-review-task-actions">
      <button type="button" className="dw-button" disabled={busy||suspended} onClick={()=>void run(async signal=>{
        setFacts(undefined);
        const current=await readAnfTask(scope,task.task_id,signal);if (!signal.aborted) setTask(current);await readFacts(current,signal);
      })}>刷新任务</button>
      {registered&&task.execution_device==='browser'&&<p role="status">已登记浏览器插件执行，请在任务列表查看接单进度，并保持中台和 Pioneer 工作台打开。</p>}
      {registered&&task.execution_device!=='browser'&&facts?.start_status==='AUTO'&&<p role="status">已为 {intent.current?.computer.device_name} 登记本次自动执行，请在任务详情查看进度。</p>}
      {metadataReady && !registered && facts && !facts.start_status && ['QUEUED','SCHEDULED'].includes(facts.state) &&
        <p role="status">尚未核实执行授权，请刷新任务后再查看。</p>}
      {launchScope && <a className="dw-button" href={pilotLaunchUrl(launchScope)}>打开员工机执行复查</a>}
      {!metadataReady && !failedStep && <button type="button" className="dw-button" disabled={busy||suspended||!file} onClick={()=>void run(submit)}>{intent.current?.executionId||task.execution_device==='browser'?'核对自动执行登记':'核对任务设置'}</button>}
      {failedStep && <button type="button" className="dw-button" disabled={busy||suspended||!file} onClick={()=>void run(async signal=>{
        const journal=getPendingAnfSubmission(scope,submissionKey.current);
        if (!journal || journal.task_id!==task.task_id || journal.execution_id!==task.execution_id)
          throw new Error('原任务记录不符，请先核对原任务。');
        const renewed=await renewUnappliedAnfMetadata(scope,journal.key,failedStep,signal);
        if (!signal.aborted) {setMetadata(renewed);setFailedStep(undefined);}
        await submit(signal);
      })}>{failedStep.step==='name'?'重新登记任务名称':'重新登记任务提醒'}</button>}
      </div>
      {facts && <CollectionDetail registration={registered?'registered':busy?'checking':undefined} task={(!metadataReady || task.execution_device==='browser') && facts.start_status==='MANUAL'?{...facts,start_status:undefined}:facts} actorId={scope.employee_id}/>}
      <button type="button" className="dw-button" disabled={busy||suspended||!metadataReady} onClick={()=>void run(async ()=>{
        if(!submissionKey.current||!task.execution_id)throw new Error('原提交记录尚未核实，请保留原任务。');
        await archiveCompletedAnfSubmission(scope,{key:submissionKey.current,task_id:task.task_id,execution_id:task.execution_id});
        submissionKey.current=null;intent.current=undefined;setRegistered(false);setPending(false);setTask(undefined);setFacts(undefined);
        resetRange();setFile(null);setOriginal(undefined);setHeaderInput('');setUsePlugin(false);presetApplied.current=false;
        setMetadata(undefined);setMetadataReady(false);setFailedStep(undefined);
      })}>准备另一项复查</button>
    </section>}
  </section>;
}

type ReadStep=AnfReadStage|'inspecting'|'values'|'preview';
const stageMessage:Record<ReadStep,string> = {
  inspecting:'正在按所选表头行重新读取已归档的原表。',
  values:'正在读取所选列的可选值，请保持页面打开。',
  preview:'正在按筛选条件核对商品范围，请保持页面打开。',
  local:'正在核对本机文件，尚未上传。',
  lookup:'正在查回这份原表的准备记录，尚未重新上传。',
  send:'本机文件已核对，正在等待中台返回原表读取和归档结果，无需重复上传。',
  resume:'已查到工作表，正在补传原表并等待归档结果。',
};
function WorkbookProgress({canSelect,stage}: {canSelect: boolean;stage:ReadStep}) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = performance.now();
    const timer = window.setInterval(() => setSeconds(Math.floor((performance.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <div>
    <div role="status">{canSelect
      ? '原表正在归档，可以先选工作表和筛选列。归档后即可读取筛选值。'
      : stageMessage[stage]}</div>
    {seconds>=30 && <p>等待时间较长，请保持页面打开，无需刷新或重复上传。{(stage==='send'||stage==='resume')&&'单次上传请求最多等待 3 分钟，超时后可查回原记录。'}</p>}
    <progress aria-label="原表读取进度" style={{width:'100%'}}/>
    <small>已等待 {seconds} 秒</small>
  </div>;
}
