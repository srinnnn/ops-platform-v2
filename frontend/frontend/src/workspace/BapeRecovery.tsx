import {useEffect,useId,useRef,useState,type ReactNode} from 'react';
import {coreRequest} from '../api/core';
import type {ReviewTask} from './reviewTaskSubmission';

type Scope=Pick<ReviewTask,'task_id'|'brand_id'|'application_id'|'shop_id'> & {execution_id:string};
type Phase='REQUIRED'|'RECEIVED'|'ARCHIVE_REQUIRED'|'ARCHIVING'|'ARCHIVED';
type Check={revision:number;phase:Phase};
export type ArchiveCheck={execution_id:string;verified:boolean};
type Recovery=Scope & {
  revision:number;state:string;store_held:boolean;closure_received:boolean;can_cancel:boolean;can_unlock:boolean;
  device_suffix:string;device_status:string;last_heartbeat_at:string|null;
  recovery_mode:string;device_confirmation?:{phase:Phase;challenge:string};
};
type Device='ready'|'unavailable'|'pending'|'closed'|'unconfirmed';

function verifiedPhase(scope:Scope,row:Recovery){
  const confirmation=row?.device_confirmation;
  if(!confirmation||typeof confirmation.challenge!=='string'||!/^[a-f0-9]{64}$/.test(confirmation.challenge)||
    row.task_id!==scope.task_id||row.execution_id!==scope.execution_id||row.brand_id!==scope.brand_id||
    row.application_id!==scope.application_id||row.shop_id!==scope.shop_id||
    typeof row.device_suffix!=='string'||!row.device_suffix||row.device_suffix.length>12||
    !['READY','BUSY','OFFLINE','UNKNOWN','QUARANTINED'].includes(row.device_status)||
    !(row.last_heartbeat_at===null||typeof row.last_heartbeat_at==='string'&&Number.isFinite(Date.parse(row.last_heartbeat_at)))||
    !Number.isSafeInteger(row.revision)||row.revision<1||row.can_cancel!==false||row.can_unlock!==false)return;
  if(['REQUIRED','ARCHIVE_REQUIRED','ARCHIVING'].includes(confirmation.phase)&&row.state==='OUTCOME_UNKNOWN'&&row.store_held===true&&
    row.closure_received===false&&row.recovery_mode==='NONE')return confirmation.phase;
  if(confirmation.phase==='ARCHIVED'&&row.state==='EXECUTION_COMPLETED'&&row.store_held===false&&
    row.closure_received===true&&row.recovery_mode==='AUTO')return confirmation.phase;
  if(confirmation.phase==='RECEIVED'&&row.state==='FAILED'&&row.store_held===false&&
    row.closure_received===true&&row.recovery_mode==='MANUAL')return confirmation.phase;
}

function follows(prior:Check,phase:Phase,revision:number){
  if(prior.phase===phase)return phase.startsWith('ARCHIV')?revision===prior.revision:revision>=prior.revision;
  // Confirming the original export leaves the execution revision unchanged until sign-off.
  if(prior.phase==='ARCHIVE_REQUIRED'&&phase==='ARCHIVING')return revision===prior.revision;
  if(phase==='ARCHIVED')return (prior.phase==='ARCHIVE_REQUIRED'||prior.phase==='ARCHIVING')&&revision===prior.revision+1;
  return prior.phase==='REQUIRED'&&phase==='RECEIVED'&&revision>prior.revision;
}

// The isolated extension handles the trusted click. The page can only request a status check.
export default function BapeRecovery({task,children,readOnly=false,reportReady=false,onArchive}:{
  task:Scope & {state:string;failure_reason?:string};children:ReactNode;readOnly?:boolean;reportReady?:boolean;
  onArchive?:(check:ArchiveCheck)=>void;
}){
  const {task_id,execution_id,brand_id,application_id,shop_id}=task;
  const failed=task.state==='FAILED';
  const [phase,setPhase]=useState<Phase|'verified'>();
  const [device,setDevice]=useState<Device>();
  const [archive,setArchive]=useState(false);
  const [clicked,setClicked]=useState(false);
  const [locked,setLocked]=useState(false);
  const latest=useRef<Check|undefined>(undefined);
  const closed=device==='closed';
  const pending=clicked||locked;
  const description=useId();

  useEffect(()=>{
    const controller=new AbortController();
    const origin=window.location.origin;
    const path='/automation/review-recovery/'+encodeURIComponent(execution_id)+'?'+new URLSearchParams({brand_id});
    let timer:number,timeout:number;
    function receive(event:MessageEvent){
      const data=event.data;
      if(event.source!==window||event.origin!==origin||data?.type!=='OPS_BAPE_CLOSURE_RESULT_V1'||
        data.task_id!==task_id||data.execution_id!==execution_id||!latest.current||
        !['ready','unavailable','pending','closed','reconfirm','unconfirmed'].includes(data.state))return;
      window.clearTimeout(timeout);
      if(data.state==='reconfirm'){
        if(latest.current.phase==='ARCHIVE_REQUIRED'&&!readOnly&&!closed){
          setClicked(false);
          setLocked(false);
          setDevice('ready');
        }
        return;
      }
      if(data.state==='pending'||data.state==='closed')setLocked(true);
      if(data.state==='closed'&&['ARCHIVE_REQUIRED','ARCHIVING'].includes(latest.current.phase)){
        setDevice('pending');
        return;
      }
      setDevice(previous=>previous==='closed'?previous:data.state);
    }
    async function check(){
      try{
        const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]);
        const row=await coreRequest<Recovery>(path,{signal});
        signal.throwIfAborted();
        const next=verifiedPhase({task_id,execution_id,brand_id,application_id,shop_id},row);
        const prior=latest.current;
        if(!next||prior&&!follows(prior,next,row.revision)||
          next.startsWith('ARCHIV')&&(failed||task.failure_reason)||
          readOnly&&next!=='ARCHIVING'&&next!=='ARCHIVED'){
          setPhase(undefined);
          if(!closed)setDevice('unavailable');
          if(!prior)return;
        }else{
          latest.current={revision:row.revision,phase:next};
          if(next.startsWith('ARCHIV')&&!prior){
            setArchive(true);
            onArchive?.({execution_id,verified:false});
          }
          if((next==='RECEIVED'||next==='ARCHIVED')&&closed){
            setPhase('verified');
            if(next==='ARCHIVED')onArchive?.({execution_id,verified:true});
            return;
          }
          setPhase(next);
          if(!closed){
            timeout=window.setTimeout(()=>setDevice('unavailable'),4500);
            window.postMessage({type:'OPS_BAPE_CLOSURE_CHECK_V1',task_id,execution_id},origin);
          }
        }
      }catch{
        if(controller.signal.aborted)return;
        setPhase(undefined);
        if(!closed)setDevice('unavailable');
      }
      timer=window.setTimeout(check,5000);
    }
    window.addEventListener('message',receive);
    void check();
    return ()=>{
      controller.abort();
      window.clearTimeout(timer);
      window.clearTimeout(timeout);
      window.removeEventListener('message',receive);
    };
  },[task_id,execution_id,brand_id,application_id,shop_id,pending,closed,failed,task.failure_reason,readOnly,onArchive]);

  if(phase==='verified'&&!archive&&failed)return <p role="status">BAPE 店铺 22 已释放。旧任务未导出，已按失败留档，未生成核价结论。请从原核价入口重新连接浏览器。</p>;
  if(phase==='verified'&&archive&&reportReady)return <p role="status">BAPE 店铺 22 的原单已归档，中台已签收。请查看核价结果。</p>;
  if(!phase&&!pending&&!archive)return children;
  const ready=(phase==='REQUIRED'||phase==='ARCHIVE_REQUIRED')&&!readOnly&&!failed&&!pending&&device==='ready';
  const archiveHint=ready?
    'BAPE 店铺 22 已导出商品，原授权已到期。本次授权仅用于核对本单全部商品和规格，并归档原文件与核价报告。不会新建任务、再次导出或修改价格。':
    phase==='ARCHIVED'||phase==='verified'?'正在核对原单签收回执和核价报告，请保留当前页面。':
    device==='unconfirmed'?'原文件或商品清单尚未核实，已停止采集并保留原单。请勿再次导出，系统会继续核对原单回执。':
    device==='unavailable'?'暂时无法核实原浏览器。请在原浏览器启用新版插件，保持中台和智慧商城登录。系统会自动核对，请勿再次导出。':
    phase==='ARCHIVING'?'已收到确认，正在核对原文件和核价结果，等待中台签收。请保持中台和智慧商城页面打开。':
    pending?'原单归档结果待确认。系统会自动核对，请勿重复提交或导出。':
    '正在核实原浏览器和本次导出，请保留当前页面，勿再次导出。';
  return <div className="pilot-feedback">
    <p id={description} role="status">{archive?archiveHint:ready?
      'BAPE 店铺 22 的采集已停止，未导出商品。确认后将结束旧任务并释放店铺，原单按失败留档，不会重新核价。此操作不可撤销。':
      pending&&(device==='unavailable'||device==='ready')?'收尾结果待确认。请保留原单，在原浏览器重新核实原任务，勿重复提交或导出。':
      device==='unavailable'?'暂时无法核实原浏览器。请在原浏览器启用新版插件并保持中台登录，系统会自动核对。请勿重复提交。':
      pending||phase==='RECEIVED'?'正在核对原浏览器和旧任务的收尾回执，请勿重复确认或导出。':
      '正在核实原浏览器，请保留当前页面，勿再次导出。'}</p>
    {(ready||clicked)&&<button type="button" data-bape-closure="" data-bape-archive={archive?'':undefined}
      hidden={archive&&!ready} data-task-id={task_id} data-execution-id={execution_id}
      aria-describedby={description} disabled={!ready} onClick={event=>{
        if(event.isTrusted&&ready){setClicked(true);setDevice('pending');}
      }}>{archive?'确认继续核验并归档':'确认结束旧任务并释放店铺'}</button>}
  </div>;
}
