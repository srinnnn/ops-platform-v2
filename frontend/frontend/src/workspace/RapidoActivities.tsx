import {readerHelp,type PlatformAccess} from './rapidoPlatform';
import {Fragment,useCallback,useEffect,useState,type ReactNode} from 'react';
import {useLocation,useSearchParams} from 'react-router-dom';
import {liveTimeout,readActivities,recovery,StandardError,type Activity,type StandardMode} from './rapidoStandardApi';

type Props={
  module:'P3'|'P4';mode:StandardMode;
  access?:PlatformAccess;
  onAccessLost?:()=>void;
  children:(activity:Activity,onDenied:(message:string)=>void,onRead:(report:Activity)=>void)=>ReactNode;
};

const field='rapido_activity';
const label=(a:Activity)=>'编号 '+a.rule_id+' · '+a.name+' · '+(a.kind==='AMOUNT_OFF'?'满减':'满件折');

export default function RapidoActivities({module,mode,children,onAccessLost,access}:Props){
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
  const platform=mode==='PLATFORM';
  const stored=platform&&attempt===0;
  const employee=access?.employee;
  const canRead=!platform||access?.execute===true;
  const [progress,setProgress]=useState('');
  const refresh=()=>{if(!canRead)return;setProgress('');setList(undefined);setAttempt(n=>n+1);};
  useEffect(()=>{
    setPeriods({});
    const controller=new AbortController();
    const timer=window.setTimeout(()=>{
      controller.abort();
      setList('读取活动场次超时。'+recovery(mode));
    },liveTimeout);
    readActivities(module,mode,controller.signal,employee,stored,setProgress).then(rows=>{
      if(!controller.signal.aborted)setList(rows);
    }).catch(error=>{
      if(controller.signal.aborted)return;
      if(error instanceof StandardError&&[401,403].includes(error.status))onAccessLost?.();
      setList(error instanceof StandardError?error.message:'暂时无法核实活动场次。'+recovery(mode));
    }).finally(()=>clearTimeout(timer));
    return ()=>{clearTimeout(timer);controller.abort();};
  },[module,mode,attempt,onAccessLost,employee,stored]);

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
  if(!list)return <p role="status">{platform&&!stored?progress||'正在请求活动列表，请保持工作台和商家活动列表页打开。':'正在读取活动场次…'}</p>;
  if(typeof list==='string'||!list.length)return <div className="rp-activity-actions">
    {typeof list==='string'?<p role="alert">{list}</p>:<p role="status">{!canRead?'当前仅可查看已保存的场次，暂无记录。':stored?'还没有已读取的活动。'+readerHelp:'当前没有可查看的常规促销活动。'}</p>}
    {canRead&&<button type="button" className="dw-button" onClick={refresh}>{stored?'读取常规促销活动':'重新读取场次'}</button>}
    {platform&&!stored&&<button type="button" className="dw-button" onClick={()=>{setList(undefined);setAttempt(0);}}>返回已保存场次</button>}
  </div>;
  if(!ids.length)return <p role="status">正在打开活动…</p>;
  const selected=ids.length===1?list.find(a=>a.rule_id===ids[0]):undefined;
  return <>
    {platform&&canRead&&<div className="rp-activity-actions"><button type="button" className="dw-button" onClick={refresh}>更新活动列表</button>
      <span>{stored?'已保存的活动列表，复查时会重新取数。':'活动列表已更新。'}仅查询，不修改商家配置。</span></div>}
    {list.length>1&&<label className="rp-activity">选择场次
      <select value={selected?.rule_id??''} onChange={event=>select(event.target.value)}>
        {!selected&&<option disabled value="">请选择活动场次</option>}
        {list.map(a=><option key={a.rule_id} value={a.rule_id}>{label(a)} · {a.history_only?'仅历史记录':periods[a.rule_id]??(a.starts_at+' 至 '+a.ends_at)}</option>)}
      </select>
    </label>}
    {selected?.history_only&&<p role="alert">活动已移出列表，或名称、优惠方式、适用品牌已变化。此编号仅显示原场历史，暂停确认和取数。请核对商家活动后更新列表。</p>}
    {selected?<Fragment key={selected.rule_id+String(!!selected.history_only)}>{children(selected,setList,onRead)}</Fragment>:
      <div className="rp-activity-actions">
        <p role="alert">链接中的场次无效或已无权查看，请重新选择。</p>
        {list.length===1&&<button type="button" className="dw-button" onClick={()=>select(list[0].rule_id)}>查看{list[0].name} · 编号 {list[0].rule_id}</button>}
      </div>}
  </>;
}
