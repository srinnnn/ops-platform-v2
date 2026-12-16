import {useEffect,useRef,useState} from 'react';
import {ApiError,coreRequest} from '../api/core';
import {boundReviewComputers,type ReviewComputer} from '../api/anfReviewStart';

type Props={employee:string;brand:string;app:string;task:string;execution:string;scheduled:boolean;onApproved?:()=>void};

export default function ReviewComputerStart(props:Props) {
  const {employee,brand,app,task,execution,scheduled,onApproved}=props;
  const [computers,setComputers]=useState<ReviewComputer[]>();
  const [id,choose]=useState('');
  const [version,reload]=useState(0);
  const [status,setStatus]=useState('');
  const [approved,setApproved]=useState('');
  const [busy,setBusy]=useState(false);
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>{
    const controller=new AbortController();
    const {signal}=controller;
    boundReviewComputers(employee,signal,{brand_id:brand,application_id:app}).then(rows=>{
      if(signal.aborted)return;
      setComputers(rows);
      choose(rows.length===1?rows[0].binding_id:'');
      setStatus(rows.length?'':'请打开本人的员工客户端，登录并开启任务领取，电脑上线后可在这里确认。');
    }).catch(()=>{if(!signal.aborted)setStatus('暂时无法确认在线电脑，请检查客户端连接后重试。');});
    return ()=>{controller.abort();pending.current?.abort();};
  },[employee,brand,app,task,execution,version]);
  useEffect(()=>{
    if(computers?.length!==0||approved)return;
    const timer=setTimeout(()=>reload(v=>v+1),5000);
    return ()=>clearTimeout(timer);
  },[computers,approved]);
  async function approve(){
    const computer=computers?.find(c=>c.binding_id===id);
    if(pending.current||!computer||computer.employee_id!==employee||!execution||!task)return;
    const controller=new AbortController();
    pending.current=controller;
    setBusy(true);setStatus('');
    const body={binding_id:id,resource_generation:computer.resource_generation,brand_id:brand,
      application_id:app,task_id:task,execution_id:execution};
    try{
      const receipt=await coreRequest<Record<string,unknown>>('/automation/my-review-starts',
        {method:'POST',body,signal:controller.signal});
      if(!receipt||Object.entries(body).some(([key,value])=>receipt[key]!==value))throw Error();
      if(!controller.signal.aborted){setApproved(computer.device_name+'（设备尾号 '+computer.resource_id.slice(-6)+'）');onApproved?.();}
    }catch(error){
      if(!controller.signal.aborted)setStatus(error instanceof ApiError&&error.code==='REVIEW_START_EXPIRED'
        ?'本次设备授权已过期，不能继续领取。请在任务记录核对原执行状态。'
        :'执行电脑尚未确认。请保持原电脑在线，用同一台电脑重新核对本次任务。');
    }finally{
      pending.current=null;
      if(!controller.signal.aborted)setBusy(false);
    }
  }
  if(approved)return <p role="status">已指定「{approved}」，请保持在线。客户端会{scheduled?'到时':''}自动领取任务。</p>;
  return <div>
    {computers?.length ? <>
      <label>执行电脑<select disabled={busy} value={id} onChange={e=>choose(e.target.value)}>
        <option value="">请选择本人的电脑</option>
        {computers.map(c=><option key={c.binding_id} value={c.binding_id}>{c.device_name}（设备尾号 {c.resource_id.slice(-6)}）</option>)}
      </select></label>
      <button type="button" className="dw-button pilot-primary biore-primary" disabled={!id||busy} onClick={approve}>
        {busy?'正在核对执行电脑…':'确认用这台电脑采集'}
      </button>
    </>:null}
    {!computers&&!status&&<p role="status">正在核对本人的在线电脑…</p>}
    {status&&<p role="status">{status}</p>}
    {(!computers?.length||status)&&<button type="button" className="dw-button" disabled={busy} onClick={()=>reload(v=>v+1)}>重新读取在线电脑</button>}
  </div>;
}
