type Kind = 'COUPON'|'LADDER'|'SALE';
type Report = {state:'saved'|'login'|'mismatch'|'failed'|'unknown'};
export const phases = {
  collect:'核对商品中', preview:'配置预览', running:'执行中', uncertain:'结果待确认',
  review:'独立复查中', passed:'复查通过', differences:'复查有差异', blocked:'待处理',
};
type Summary = {
  task_id:string; kind:Kind; phase:keyof typeof phases; revision:number; checked:number; total:number;
};
export type HistoryItem = Summary & {name:string; updated_at?:string};
type Result = {kind:Kind; status:string; rows:unknown[]; issues:{reason:string; banner?:string}[]; preview_sha256:string};
export type Batch<T> = Summary & {
  environment:'readonly'|'isolated'; can_execute:boolean; pending_attributes?:string[]; message:string;
  steps:{name:string; status:string; reference?:string}[]; differences:string[];
  codes:string[]; status:'COLLECTING'|'PREVIEW_READY'|'NEEDS_INPUT'; preview:T|null;
};
type Request<T> = (body:Record<string,unknown>)=>Promise<Batch<T>>;

export class PromotionError extends Error {
  constructor(message:string, readonly status?:number) { super(message); }
}

export const hasCouponReader = ()=>document.documentElement.dataset.bapeCouponReader==='1';
const freshId = ()=>crypto.randomUUID().replaceAll('-','');
const taskId = /^[a-f0-9]{64}$/;
const invalid = '中台返回的核对记录不完整，请重新读取进度。';

function validSummary(row:Summary, kind:Kind) {
  return row?.kind===kind && typeof row.task_id==='string' && taskId.test(row.task_id) &&
    Object.hasOwn(phases,row.phase) && Number.isSafeInteger(row.revision) && row.revision>0 &&
    Number.isSafeInteger(row.total) && row.total>0 && row.total<=10000 &&
    Number.isSafeInteger(row.checked) && row.checked>=0 && row.checked<=row.total;
}

export function historyItems(items:HistoryItem[],kind:Kind) {
  if (!Array.isArray(items) || !items.every(item=>validSummary(item,kind) &&
      typeof item.name==='string' && !!item.name.trim() &&
      (item.updated_at===undefined || (typeof item.updated_at==='string' && Number.isFinite(Date.parse(item.updated_at))))) ||
      new Set(items.map(row=>row.task_id)).size!==items.length) throw new PromotionError(invalid);
  return items;
}

function validate<T extends Result>(batch:Batch<T>,kind:Kind,expectedId?:string) {
  if (!validSummary(batch,kind) || (expectedId && batch.task_id!==expectedId) ||
      !['isolated','readonly'].includes(batch.environment) || typeof batch.can_execute!=='boolean' ||
      typeof batch.message!=='string' || !Array.isArray(batch.codes) ||
      !Array.isArray(batch.steps) || !batch.steps.every(step=>typeof step?.name==='string' &&
        typeof step.status==='string' && (step.reference===undefined || typeof step.reference==='string')) ||
      !Array.isArray(batch.differences) || !batch.differences.every(item=>typeof item==='string') ||
      (batch.phase==='passed' && batch.differences.length) ||
      (batch.environment==='readonly' && !['collect','preview','blocked'].includes(batch.phase)))
    throw new PromotionError(invalid);
  if (batch.pending_attributes!==undefined && (!Array.isArray(batch.pending_attributes) ||
      !batch.pending_attributes.every(item=>typeof item==='string' && !!item.trim()))) throw new PromotionError(invalid);
  if (batch.phase==='collect') {
    if (batch.status!=='COLLECTING' || batch.preview!==null || !batch.codes.length ||
        batch.codes.length>Math.min(10,batch.total-batch.checked) ||
        new Set(batch.codes).size!==batch.codes.length ||
        batch.codes.some(code=>typeof code!=='string' || !code || code.length>64 || /\s/.test(code)))
      throw new PromotionError(invalid);
  } else if (batch.codes.length || !['PREVIEW_READY','NEEDS_INPUT'].includes(batch.status) ||
      batch.preview?.status!==batch.status || batch.preview.kind!==kind || batch.preview.rows?.length!==batch.total ||
      batch.checked!==batch.total || (!['preview','blocked'].includes(batch.phase) && batch.status!=='PREVIEW_READY' && !creatingAttributes(batch)))
    throw new PromotionError(invalid);
}

export function creatingAttributes<T extends Result>(batch?:Batch<T>) {
  const names=batch?.pending_attributes;
  const issues=batch?.preview?.issues;
  return batch?.kind==='SALE' && batch.status==='NEEDS_INPUT' && batch.environment==='isolated' &&
    !!names?.length && !!issues?.length && names.every(name=>issues.some(item=>item.banner===name)) &&
    issues.every(item=>item.reason==='BANNER_VALUE_MISSING' && !!item.banner && names.includes(item.banner));
}

export function canConfirm<T extends Result>(batch?:Batch<T>) {
  return batch?.phase==='preview' && batch.environment==='isolated' && batch.can_execute &&
    ((batch.status==='PREVIEW_READY' && !batch.pending_attributes?.length) || creatingAttributes(batch)) &&
    !batch.differences.length;
}

function waitForLogin(signal:AbortSignal) {
  return new Promise<void>((resolve,reject)=>{
    const stop=()=>{clearTimeout(timer);reject(signal.reason);};
    const timer=setTimeout(()=>{signal.removeEventListener('abort',stop);resolve();},10000);
    signal.addEventListener('abort',stop,{once:true});
  });
}

// Send no merchant data to the extension. It retrieves its own authorized batch from P3.
function pluginReport(task_id:string, revision:number, kind:Kind, signal:AbortSignal) {
  return new Promise<Report>((resolve,reject)=>{
    signal.throwIfAborted();
    if (!hasCouponReader()) throw new PromotionError('插件已断开，请重新连接插件后继续核对。');
    const origin=window.location.origin;
    const id=freshId();
    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener('abort',stop);
      window.removeEventListener('message',receive);
    }
    function stop() {
      cleanup();
      reject(signal.reason);
    }
    function receive(event:MessageEvent) {
      if (event.source!==window || event.origin!==origin || event.data?.type!=='OPS_BAPE_COUPON_RESULT' ||
          event.data.id!==id) return;
      cleanup();
      resolve(event.data.report);
    }
    const timer=setTimeout(()=>{
      cleanup();
      reject(new PromotionError('插件读取超时，结果待确认。请检查插件连接，再核对原任务。'));
    },120000);
    signal.addEventListener('abort',stop,{once:true});
    window.addEventListener('message',receive);
    try {
      window.postMessage({type:'OPS_BAPE_COUPON_READ',id,task_id,revision,kind},origin);
    } catch {
      cleanup();
      reject(new PromotionError('暂时无法联系插件，请重新连接插件后继续核对。'));
    }
  });
}

export class PromotionTask {
  id?:string;
  private requestId?:string;
  progress='';
  private readonly key:string;

  constructor(scope:string, private readonly kind:Kind) {
    this.key='bape-promotion:'+scope+':'+kind;
    try {
      const saved=sessionStorage.getItem(this.key);
      if (saved && taskId.test(saved)) this.id=saved;
    } catch { /* A disabled storage area only prevents recovery after closing the dialog. */ }
  }

  clear() {
    this.id=undefined;
    this.progress='';
    this.requestId=undefined;
    try { sessionStorage.removeItem(this.key); } catch { /* No browser storage. */ }
  }

  open(id:string) {
    if (!taskId.test(id)) throw new PromotionError(invalid);
    this.id=id;
    try { sessionStorage.setItem(this.key,id); } catch { /* The task remains available from history. */ }
  }

  async run<T extends Result>(
    request:Request<T>, content:string, signal:AbortSignal, progress:(message:string)=>void,
    update:(batch:Batch<T>)=>void, confirm?:Batch<T>, verify=false,
  ) {
    const read=()=>request({operation:'task',task_id:this.id});
    let batch:Batch<T>;
    if (confirm) {
      if (!this.id || confirm.task_id!==this.id || !canConfirm(confirm)) throw new PromotionError(invalid);
      try {
        batch=await request({operation:'confirm',task_id:this.id,revision:confirm.revision,
          preview_sha256:confirm.preview!.preview_sha256});
      } catch (e) {
        signal.throwIfAborted();
        if (e instanceof PromotionError && (!e.status || (e.status<500 && e.status!==409))) throw e;
        progress('确认结果待核实，正在读取原任务…');
        batch=await read();
      }
    } else if (this.id) {
      progress('正在读取原任务…');
      batch=await read();
    } else {
      this.requestId??=freshId();
      batch=await request({operation:'prepare',file_base64:content,request_id:this.requestId});
    }
    signal.throwIfAborted();
    validate(batch,this.kind,this.id);
    if (confirm && (batch.environment!==confirm.environment || batch.revision<=confirm.revision ||
        (!creatingAttributes(confirm) && batch.preview?.preview_sha256!==confirm.preview?.preview_sha256)))
      throw new PromotionError('确认结果待核实，请先查看原任务，勿重复提交。');
    this.open(batch.task_id);
    while (true) {
      update(batch);
      const {checked,total,revision,phase}=batch;
      this.progress=phase==='collect' ? '已核对 '+checked+' / '+total+' 款。' : '';
      if (!['collect','running','review'].includes(phase) && !(verify && phase==='uncertain')) return;
      progress(phase==='collect' ? '正在读取 BAPE 商品，'+this.progress : phases[phase]+'…');
      const report=await pluginReport(batch.task_id,revision,this.kind,signal);
      signal.throwIfAborted();
      if (report?.state==='mismatch')
        throw new PromotionError('当前店铺与 BAPE 不符，请切回对应店铺后核实原任务。');
      if (report?.state==='login') {
        progress(this.progress+'请在已连接插件的浏览器中登录 BAPE 商城，登录后会自动继续。');
        await waitForLogin(signal);
        // An interrupted write may now only query its receipt, never replay the command.
        if (phase==='running') verify=true;
      } else if (report?.state!=='saved' && report?.state!=='unknown') {
        throw new PromotionError(phase==='collect' ? '商品读取中断，请检查插件和商城登录状态。'
          : '插件未能确认本步结果，请检查连接并核实原任务。');
      }
      // Page messages are only wakeups. Only the scoped task read can advance the UI.
      const next=await read();
      signal.throwIfAborted();
      validate(next,this.kind,this.id);
      const refreshAttributes=creatingAttributes(batch) && next.phase==='collect' && next.revision>revision;
      if (next.environment!==batch.environment || next.total!==total || next.revision<revision ||
          (!refreshAttributes && (next.checked<checked || (batch.preview &&
            next.preview?.preview_sha256!==batch.preview.preview_sha256))))
        throw new PromotionError(invalid);
      if (report.state==='login' && phase==='running' && next.phase==='running')
        throw new PromotionError('请先核实登录中断前的操作结果。');
      if (report.state!=='login') {
        verify=false;
        if (next.revision===revision || (phase==='collect' && next.checked<checked+batch.codes.length))
          throw new PromotionError('本步核对结果尚未确认，请先核实原任务。');
        if (report.state==='unknown' && ['running','review','collect'].includes(next.phase)) {
          update(next);
          throw new PromotionError('插件回传结果待确认，请先核实原任务。');
        }
      }
      batch=next;
    }
  }
}
