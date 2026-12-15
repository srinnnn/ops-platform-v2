import {Fragment,useCallback,useEffect,useRef,useState} from 'react';
import {ApiError,coreRequest} from '../api/core';
import {confirmOperation,getOperation,operationReceiptsChanged} from '../api/operations';
import {notificationPath,readDeliveryHistory,type Delivery} from '../api/taskNotificationHistory';

const states:Record<Delivery['status'],string>={
  AWAITING:'等待任务结果',ADVANCE_PENDING:'等待提醒时间',PENDING:'待发送',CLAIMED:'发送中',
  ACCEPTED:'飞书已接收',REJECTED:'发送失败',UNKNOWN:'发送结果待确认',CANCELLED:'已取消',SUPPRESSED:'已停止发送',
};
const triggers:Record<string,string>={
  REMINDER:'任务提醒',REVIEW_ADVANCE:'提前提醒',WAITING_FOR_USER:'登录授权',RESULT:'任务结果',UNCERTAIN:'结果待确认',
};
const pending=new Set(['PENDING','CLAIMED','UNKNOWN','AWAITING','ADVANCE_PENDING']);
type Retry={operation:string;notification:string;revision:number};

async function verifyRetry(actor:string,execution:string,original:string,items:Delivery[],signal:AbortSignal) {
  const record=JSON.parse(original) as Retry;
  if(!record || !/^[a-f0-9]{32}$/.test(record.notification) || !Number.isSafeInteger(record.revision) ||
    record.revision<1 || typeof record.operation!=='string')throw Error();
  const receipt=await getOperation(actor,record.operation,signal);
  if(receipt.operation_type!=='task-notification.retry')throw Error();
  const applied=receipt.state==='COMMITTED';
  if(applied) {
    const ref=receipt.result_ref;
    const row=items.find(item=>item.notification_id===record.notification);
    if(ref?.type!=='task-notification' || ref.id!==record.notification || ref.execution_id!==execution ||
      ref.employee_id!==actor || ref.revision!==record.revision+1 || !row || row.revision<ref.revision)throw Error();
  } else if(receipt.state!=='NOT_APPLIED')throw Error();
  if(receipt.acknowledgement_state!=='ACKNOWLEDGED')
    await confirmOperation(actor,record.operation,applied?'OBJECT_VERIFIED':'OUTCOME_ACKNOWLEDGED',signal);
  return applied;
}

export default function TaskNotificationHistory({actor,execution}:{actor:string;execution:string}) {
  if(!actor || !execution)return null;
  return <History key={JSON.stringify([actor,execution])} actor={actor} execution={execution}/>;
}

function History({actor,execution}:{actor:string;execution:string}) {
  const storageKey='ops-notification-retry:'+encodeURIComponent(actor)+':'+encodeURIComponent(execution);
  const current=useRef<AbortController|null>(null);
  const [rows,setRows]=useState<Delivery[]>();
  const [busy,setBusy]=useState(false),[blocked,setBlocked]=useState(false);
  const [notice,setNotice]=useState(''),[failure,setFailure]=useState('');
  const [confirming,setConfirming]=useState<Delivery>();

  const read=useCallback(async (retry?:Delivery)=>{
    if(current.current || retry && (retry.status!=='REJECTED' || retry.message_id))return;
    const controller=new AbortController();
    current.current=controller;
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]);
    setBusy(true);setConfirming(undefined);setFailure('');setNotice('');
    try {
      let original:string|null=null;
      let locked=false;
      try {
        original=localStorage.getItem(storageKey);
        if(retry && original===null){
          const operation=crypto.randomUUID(),idempotencyKey=crypto.randomUUID();
          const body={notification_id:retry.notification_id,expected_revision:retry.revision};
          original=JSON.stringify({operation,notification:retry.notification_id,revision:retry.revision});
          localStorage.setItem(storageKey,original);
          if(localStorage.getItem(storageKey)!==original)throw Error();
          try {
            await coreRequest(notificationPath(execution)+'/retry',{method:'POST',body,operationId:operation,idempotencyKey,signal});
          } catch(reason) {
            if(reason instanceof ApiError && reason.outcome==='NOT_APPLIED' && localStorage.getItem(storageKey)===original){
              localStorage.removeItem(storageKey);original=null;
              setNotice('重试未生效，请核对发送状态和当前权限。');
            }
            // An uncertain POST is followed only by reads of the original operation.
          }
        }
      } catch {
        locked=true;
        setNotice('无法保存或读取原操作，请核对“我的操作”。已暂停重试。');
      }
      const items=await readDeliveryHistory(execution,signal);
      if(controller.signal.aborted)return;
      setRows(items);
      if(!locked && original!==null) {
        try {
          const applied=await verifyRetry(actor,execution,original,items,signal);
          signal.throwIfAborted();
          if(localStorage.getItem(storageKey)!==original)throw Error();
          localStorage.removeItem(storageKey);
          window.dispatchEvent(new Event(operationReceiptsChanged));
          setNotice(applied?'已接收重试请求，发送结果见下方记录。':'重试未生效，请核对发送记录。');
        } catch {
          locked=true;
          setNotice('重试结果待确认，系统将继续核对原操作，不会重复发送。');
        }
      }
      setBlocked(locked);
    } catch(reason) {
      if(!controller.signal.aborted) {
        setRows(undefined);
        setFailure(reason instanceof ApiError && [401,403,404].includes(reason.status)
          ?'当前账号无法查看此任务的发送记录。':'暂时无法核对发送记录，请重新查询。查询不会重发通知。');
      }
    } finally {
      if(!controller.signal.aborted){current.current=null;setBusy(false);}
    }
  },[actor,execution,storageKey]);
  useEffect(()=>{
    void read();
    return ()=>{current.current?.abort();current.current=null;};
  },[read]);
  useEffect(()=>{
    if(busy || !rows || confirming || !blocked && !rows.some(row=>pending.has(row.status)))return;
    const refresh=()=>{if(!document.hidden)void read();};
    const timer=window.setInterval(refresh,10000);
    document.addEventListener('visibilitychange',refresh);
    return ()=>{window.clearInterval(timer);document.removeEventListener('visibilitychange',refresh);};
  },[rows,busy,blocked,confirming,read]);

  return <section aria-label="飞书发送记录">
    <h4>飞书发送记录</h4>
    {failure && <p role="alert">{failure}</p>}
    {busy?<p role="status">正在核对发送记录…</p>:notice && <p role="status">{notice}</p>}
    {rows?.length===0 && <p>暂无发送记录。</p>}
    {rows?.some(row=>row.status==='UNKNOWN') && <p>正在核对飞书回执，结果确认前不会重发。</p>}
    {!!rows?.length && <dl className="dw-dispatch-detail">{rows.map(row=>{
      const trigger=triggers[row.trigger.split(':')[0]];
      const person=row.recipient_name || '接收人待核实';
      return <Fragment key={row.notification_id}>
        <dt>{trigger}</dt>
        <dd>{person} · {states[row.status]}
          <br/><time dateTime={row.updated_at}>{new Date(row.updated_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}（北京时间）</time>
          {row.status==='REJECTED' && !row.message_id && !blocked && (confirming===row?<div>
            <p>只向{person}重新发送这条{trigger}，不会重新执行任务。</p>
            <button type="button" className="dw-button" disabled={busy} onClick={()=>void read(row)}>确认重发</button>
            <button type="button" className="dw-button" onClick={()=>setConfirming(undefined)}>取消</button>
          </div>:<button type="button" className="dw-button" aria-label={'重试发送给'+person+'的'+trigger}
            disabled={busy} onClick={()=>setConfirming(row)}>重试发送</button>)}
        </dd>
      </Fragment>;
    })}</dl>}
    <button type="button" className="dw-button" disabled={busy} onClick={()=>void read()}>核对发送记录</button>
  </section>;
}
