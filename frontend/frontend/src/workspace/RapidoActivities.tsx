import {Fragment,useCallback,useEffect,useState,type ReactNode} from 'react';
import {useLocation,useSearchParams} from 'react-router-dom';
import {liveTimeout,readActivities,recovery,StandardError,type Activity,type StandardMode} from './rapidoStandardApi';

type Props={
  module:'P3'|'P4';mode:StandardMode;
  onAccessLost?:()=>void;
  children:(activity:Activity,onDenied:(message:string)=>void,onRead:(report:Activity)=>void)=>ReactNode;
};

const field='rapido_activity';
const label=(a:Activity)=>'编号 '+a.rule_id+' · '+a.name+' · '+(a.kind==='AMOUNT_OFF'?'满减':'满件折');

export default function RapidoActivities({module,mode,children,onAccessLost}:Props){
  const [params,setParams]=useSearchParams();
  const {pathname,state}=useLocation();
  const creating=pathname==='/workspace/create';
  const [list,setList]=useState<Activity[]|string>();
  // Keep the selected input stable. Changing it would start a second merchant read.
  const [periods,setPeriods]=useState<Record<string,string>>({});
  const onRead=useCallback(({rule_id,starts_at,ends_at}:Activity)=>{
    setPeriods(previous=>({...previous,[rule_id]:starts_at+' 至 '+ends_at}));
  },[]);
  const [attempt,setAttempt]=useState(0);
  useEffect(()=>{
    setPeriods({});
    const controller=new AbortController();
    const timer=window.setTimeout(()=>{
      controller.abort();
      setList('读取活动场次超时。'+recovery(mode));
    },liveTimeout);
    readActivities(module,mode,controller.signal).then(rows=>{
      if(!controller.signal.aborted)setList(rows);
    }).catch(error=>{
      if(controller.signal.aborted)return;
      if(error instanceof StandardError&&[401,403].includes(error.status))onAccessLost?.();
      setList(error instanceof StandardError?error.message:'暂时无法核实活动场次。'+recovery(mode));
    }).finally(()=>clearTimeout(timer));
    return ()=>{clearTimeout(timer);controller.abort();};
  },[module,mode,attempt,onAccessLost]);

  const ids=params.getAll(field);
  useEffect(()=>{
    if(!creating&&Array.isArray(list)&&list.length&&!params.has(field)){
      const next=new URLSearchParams(params);
      next.set(field,list[0].rule_id);
      setParams(next,{replace:true,state});
    }
  },[list,params,setParams,creating,state]);
  function select(id:string){
    const next=new URLSearchParams(params);
    next.set(field,id);
    setParams(next,{state});
  }

  if(creating)return null;
  if(!list)return <p role="status">正在读取活动场次…</p>;
  if(typeof list==='string'||!list.length)return <div className="rp-activity-actions">
    {typeof list==='string'?<p role="alert">{list}</p>:<p role="status">当前没有可查看的常规促销活动。</p>}
    <button type="button" className="dw-button" onClick={()=>{setList(undefined);setAttempt(n=>n+1);}}>重新读取场次</button>
  </div>;
  if(!ids.length)return <p role="status">正在打开活动…</p>;
  const selected=ids.length===1?list.find(a=>a.rule_id===ids[0]):undefined;
  return <>
    {list.length>1&&<label className="rp-activity">选择场次
      <select value={selected?.rule_id??''} onChange={event=>select(event.target.value)}>
        {!selected&&<option disabled value="">请选择活动场次</option>}
        {list.map(a=><option key={a.rule_id} value={a.rule_id}>{label(a)} · {periods[a.rule_id]??(a.starts_at+' 至 '+a.ends_at)}</option>)}
      </select>
    </label>}
    {selected?<Fragment key={selected.rule_id}>{children(selected,setList,onRead)}</Fragment>:
      <div className="rp-activity-actions">
        <p role="alert">链接中的场次无效或已无权查看，请重新选择。</p>
        {list.length===1&&<button type="button" className="dw-button" onClick={()=>select(list[0].rule_id)}>查看{list[0].name} · 编号 {list[0].rule_id}</button>}
      </div>}
  </>;
}
