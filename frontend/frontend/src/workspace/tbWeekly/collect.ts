import {ApiError} from '../../api/core';
import {checkRun, completed, denied, kinds, readRun, request, valid, type Kind, type Run} from './api';

type PluginResult = {status:string; capture?:{
  task_id:string; project:string; start:string; end:string; widget:number; total:number;
}};
const messages:Record<string,string> = {
  REOPEN:'请在有数确认店铺为「ToryBurch线上精品店」，重新打开「渠道分析」。打开后会自动继续。',
  STORE:'请在腾讯有数切换到「ToryBurch线上精品店」，再打开「渠道分析」。',
  LOGIN:'请在这个浏览器登录腾讯有数，打开 ToryBurch 的「渠道分析」。连接后会自动继续。',
  SCHEMA:'有数的明细列发生变化，请联系管理员核对数据字典。',
  INCOMPLETE:'有数返回的日期或明细不完整，已收到的表仍保留。请核对后继续。',
  EMPTY:'这一周没有明细，请核对有数的日期和数据。',
};

function read(run: Run, kind: Kind, signal: AbortSignal) {
  signal.throwIfAborted();
  const {task_id,project,start,end} = run;
  return new Promise<PluginResult>((resolve,reject)=>{
    const id = crypto.randomUUID();
    let connected = false;
    function stop() {
      window.removeEventListener('message',receive);
      signal.removeEventListener('abort',abort);
      clearTimeout(timer);
    }
    function abort() {stop(); reject(signal.reason);}
    function timeout() {
      stop();
      reject(Error(connected ? '读取有数超时，请检查网络后继续。' : '请启用支持渠道周报的员工数字工作站插件，再继续。'));
    }
    function receive(event:MessageEvent) {
      if (event.source!==window || event.origin!==location.origin || event.data?.id!==id) return;
      if (event.data.type==='TB_WEEKLY_CONNECTED' && !connected) {
        connected=true;
        clearTimeout(timer);
        timer=setTimeout(timeout,60000);
      } else if (event.data.type==='TB_WEEKLY_RESULT' && connected) {
        stop();
        resolve(event.data.result ?? {status:'UNAVAILABLE'});
      }
    }
    let timer = setTimeout(timeout,2000);
    signal.addEventListener('abort',abort,{once:true});
    window.addEventListener('message',receive);
    window.postMessage({type:'TB_WEEKLY_READ',id,job:{task_id,start,end,kind,project,brand_id:run.brand_id,employee_id:run.employee_id}},location.origin);
  });
}

function pause(signal: AbortSignal) {
  return new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},5000);
    function abort(){clearTimeout(timer);reject(signal.reason);}
    signal.addEventListener('abort',abort,{once:true});
    if (signal.aborted) abort();
  });
}

export async function advance(original: Run, signal: AbortSignal, progress:(label:string, waiting?:string)=>void) {
  const scope = {brand:original.brand_id,employee:original.employee_id};
  const path='/'+original.task_id;
  let run=original;
  async function save(url:string, body:unknown) {
    try {
      return checkRun(await request<Run>(scope.brand,path+url,signal,body),scope,original);
    } catch(error) {
      if (signal.aborted || denied(error)) throw error;
      if (error instanceof ApiError && error.status===422) throw Error(messages.INCOMPLETE);
      progress('正在核对已收到的明细和文件…');
      return readRun(scope,original,signal);
    }
  }
  for (const kind of kinds) {
    if (run.received.includes(kind)) continue;
    const title=kind==='uv'?'二级渠道明细':'引流渠道明细';
    progress('正在读取'+title+'…');
    let response=await read(run,kind,signal);
    while (['LOGIN','STORE','REOPEN'].includes(response.status)) {
      progress(messages[response.status]+(response.status==='STORE'?' 切换后会自动继续。':''),
        response.status==='LOGIN'?'等待登录腾讯有数':response.status==='STORE'?'等待切换店铺':'等待打开渠道分析');
      await pause(signal);
      run=await readRun(scope,original,signal);
      if (run.received.includes(kind)) break;
      response=await read(run,kind,signal);
    }
    if (run.received.includes(kind)) continue;
    if (response.status==='RECHECK') {
      run=await readRun(scope,original,signal);
      if (run.received.includes(kind)) continue;
      throw Error('明细接收结果待确认，请在原任务继续核对。');
    }
    if (response.status==='DENIED') throw new ApiError(403,'WEEKLY_DENIED');
    if (response.status!=='OK') throw Error(messages[response.status] || '有数暂时无法读取，请稍后继续。');
    const packet=response.capture;
    valid(packet && packet.task_id===run.task_id && packet.project===run.project &&
      packet.start===run.start && packet.end===run.end && packet.widget===(kind==='uv'?35605880:35605737));
    progress('正在核对'+title+'…');
    run=await save('/sources/'+kind,packet);
    if (!run.received.includes(kind) || run.counts[kind]!==packet.total) throw Error('明细接收结果待确认，请在原任务继续核对。');
  }
  if (!completed(run)) {
    valid(run.state==='READY');
    progress('已收到两张明细，正在生成周报…');
    run=await save('/finish',{});
  }
  if (!completed(run)) throw Error('文件生成结果待确认，请在原任务继续。');
  return run;
}
