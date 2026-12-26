import {scopedTasks} from './dispatchScope';
import EmployeeTaskDetail from './EmployeeTaskDetail';
import {columbiaWorkbenchRegistrations} from '../brands/columbia/registration';
import React,{useLayoutEffect,useRef,useState} from 'react';
import {coreRequest,ApiError} from '../api/core';
import {type DispatchPage,type DispatchRow} from '../api/platformTasks';
import DetailDrawer from '../admin/DetailDrawer';
import {type Brand,type Application} from './catalog';

export default function ResumeWork({brand,brands,apps,ready}:{
  brand:string;brands:Brand[];apps:Application[];ready:boolean;
}) {
  const [trigger,setTrigger]=useState<HTMLButtonElement|null>(null);
  const [row,setRow]=useState<DispatchRow|null>(null);
  const [message,setMessage]=useState('');
  const pending=useRef<AbortController|null>(null);
  useLayoutEffect(()=>{
    close();
    return ()=>pending.current?.abort();
  },[ready,brand,brands,apps]);
  function close(){
    pending.current?.abort();
    setTrigger(null);
    setRow(null);
    setMessage('');
  }
  async function open(button:HTMLButtonElement){
    pending.current?.abort();
    const request=new AbortController();
    pending.current=request;
    setRow(null);
    setMessage('正在读取任务…');
    setTrigger(button);
    try {
      const q=new URLSearchParams({view:'tasks'});
      if(brand)q.set('brand_id',brand);
      for(const status of ['running','']){
        if(status)q.set('status',status);
        else q.delete('status');
        const page=await coreRequest<DispatchPage>('/me/platform-tasks?'+q,{signal:request.signal});
        if(request.signal.aborted)return;
        const latest=scopedTasks(page,brand,brands,apps)[0];
        if(latest){
          setRow(latest);
          setMessage('');
          return;
        }
      }
      setMessage('当前范围没有可继续的任务。');
    } catch(error){
      if(!request.signal.aborted)setMessage(error instanceof ApiError && [401,403].includes(error.status)
        ?'当前账号无权查看此范围的任务。':'任务暂时无法读取。');
    }
  }
  return <>
    <button type="button" className="dw-quick" aria-label="继续上次工作" disabled={!ready} onClick={event=>void open(event.currentTarget)}>
      <span className="dw-quick-icon" aria-hidden="true">↗</span><span><strong>继续上次工作</strong><small>回到最近处理的任务</small></span>
    </button>
    {ready && trigger && <DetailDrawer title="继续上次工作" closeLabel="关闭任务详情" trigger={trigger} onClose={close}>
      {message && <p role="status">{message}</p>}
      {row && <EmployeeTaskDetail key={row.execution_id} row={row} brands={brands} apps={apps} registrations={columbiaWorkbenchRegistrations}/>}
    </DetailDrawer>}
  </>;
}
