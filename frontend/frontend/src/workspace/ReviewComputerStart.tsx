import {OriginalReviewEntry} from './OriginalReviewEntry';
import {useEffect,useRef,useState} from 'react';
import {ApiError,coreRequest} from '../api/core';
import {boundReviewComputers,type ReviewComputer} from '../api/anfReviewStart';

type Props={employee:string;brand:string;app:string;task:string;execution:string;scheduled:boolean;onApproved?:()=>void};

export default function ReviewComputerStart(props:Props) {
  return <ComputerForm key={JSON.stringify([props.employee,props.brand,props.app,props.task,props.execution])} {...props}/>;
}

function sameDevice(a:ReviewComputer,b:ReviewComputer){
  return a.binding_id===b.binding_id && a.resource_id===b.resource_id &&
    a.resource_generation===b.resource_generation && a.employee_id===b.employee_id;
}

function ComputerForm(props:Props){
  const {employee,brand,app,task,execution,scheduled,onApproved}=props;
  const [computers,setComputers]=useState<ReviewComputer[]>();
  const [selected,choose]=useState<ReviewComputer|null>();
  const [refreshing,setRefreshing]=useState(false);
  const [readError,setReadError]=useState(false);
  const id=selected?.binding_id??'';
  const [version,reload]=useState(0);
  const [status,setStatus]=useState('');
  const [approved,setApproved]=useState('');
  const [busy,setBusy]=useState(false);
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  useEffect(()=>{
    if(busy||approved)return;
    const controller=new AbortController();
    const {signal}=controller;
    let timer:ReturnType<typeof setTimeout>;
    async function refresh(){
      setRefreshing(true);
      let delay=5000;
      try{
        const rows=await boundReviewComputers(employee,signal,{brand_id:brand,application_id:app});
        if(signal.aborted||pending.current)return;
        setComputers(rows);
        setReadError(false);
        if(rows.length)delay=15000;
        choose(previous=>{
          if(previous===undefined)return rows.length===1?rows[0]:rows.length?null:undefined;
          return previous&&rows.find(row=>sameDevice(row,previous))||null;
        });
      }catch{
        if(!signal.aborted&&!pending.current)setReadError(true);
      }finally{
        if(!signal.aborted&&!pending.current){
          setRefreshing(false);
          timer=setTimeout(refresh,delay);
        }
      }
    }
    void refresh();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[employee,brand,app,version,busy,approved]);
  async function approve(){
    const computer=computers?.find(c=>c.binding_id===id);
    if(pending.current||!computer||computer.employee_id!==employee||!execution||!task)return;
    const controller=new AbortController();
    pending.current=controller;
    setBusy(true);setStatus('');
    const {signal}=controller;
    let checked=false;
    const body={binding_id:id,resource_generation:computer.resource_generation,brand_id:brand,
      application_id:app,task_id:task,execution_id:execution};
    try{
      const rows=await boundReviewComputers(employee,signal,{brand_id:brand,application_id:app});
      if(signal.aborted)return;
      setComputers(rows);
      setReadError(false);
      if(!rows.some(row=>sameDevice(row,computer))){
        choose(null);
        setStatus('原电脑已离线或授权已变化，请重新选择执行电脑。');
        return;
      }
      checked=true;
      const receipt=await coreRequest<Record<string,unknown>>('/automation/my-review-starts',
        {method:'POST',body,signal:controller.signal});
      if(!receipt||Object.entries(body).some(([key,value])=>receipt[key]!==value))throw Error();
      if(!controller.signal.aborted){setApproved(computer.device_name+'（设备尾号 '+computer.resource_id.slice(-6)+'）');onApproved?.();}
    }catch(error){
      if(signal.aborted)return;
      if(!checked){setReadError(true);return;}
      if(error instanceof ApiError&&error.code==='REVIEW_START_OUTSIDE_LOGIN'){
        setStatus(error.message);
        return;
      }
      setStatus(error instanceof ApiError&&error.code==='REVIEW_START_EXPIRED'
        ?'本次设备授权已过期，不能继续领取。请在任务记录核对原执行状态。'
        :'执行电脑尚未确认。请保持原电脑在线，用同一台电脑重新核对本次任务。');
    }finally{
      pending.current=null;
      if(!controller.signal.aborted)setBusy(false);
    }
  }
  if(approved)return <p role="status">已指定「{approved}」，请保持在线。客户端会{scheduled?'到时':''}自动领取任务。</p>;
  return <OriginalReviewEntry action="指定采集电脑">
    {computers?.length ? <>
      <label>执行电脑<select disabled={busy||readError} value={id} onChange={e=>{
        choose(computers.find(row=>row.binding_id===e.target.value)??null);
        setStatus('');
      }}>
        <option value="">请选择本人的电脑</option>
        {computers.map(c=><option key={c.binding_id} value={c.binding_id}>{c.device_name}（设备尾号 {c.resource_id.slice(-6)}）</option>)}
      </select></label>
      <button type="button" className="dw-button pilot-primary biore-primary" disabled={!id||busy||readError} onClick={approve}>
        {busy?'正在核对执行电脑…':'确认用这台电脑采集'}
      </button>
    </>:null}
    {readError?<p role="status">暂时无法确认在线电脑，请检查客户端连接后重新读取。</p>
      :!computers?<p role="status">正在核对本人的在线电脑…</p>
      :!computers.length&&<p role="status">暂无在线电脑。请在原电脑登录复查程序并开启任务领取，上线后在这里确认。</p>}
    {status&&<p role="status">{status}</p>}
    <button type="button" className="dw-button" disabled={busy||refreshing} onClick={()=>reload(v=>v+1)}>重新读取在线电脑</button>
  </OriginalReviewEntry>;
}
