import React,{useEffect,useState} from 'react';
import {Link} from 'react-router-dom';
import {apiFetch} from '../api/http.js';
import {bioreBrand} from '../api/p4';

const path='/automation/my-review-schedules';
const statusLabels={SCHEDULED:'待执行',DISPATCHED:'已派发',BLOCKED:'需要处理',CANCELLED:'已取消'};
type Schedule={schedule_id:string;task_id:string;brand_id:string;application_id:string;due_at:string;status:keyof typeof statusLabels};
function readable(row:Schedule) {
  return row && typeof row.schedule_id==='string' && typeof row.task_id==='string' && row.brand_id===bioreBrand &&
    row.application_id==='p4-biore-review' && Object.hasOwn(statusLabels,row.status) && Number.isFinite(Date.parse(row.due_at));
}
export default function ReviewSchedules({brand}:{brand?:string}) {
  const [items,setItems]=useState<Schedule[]|null>(null),[error,setError]=useState(''),[revision,setRevision]=useState(0);
  const [cancelling,setCancelling]=useState('');
  useEffect(()=>{
    const ctrl=new AbortController();let timer:ReturnType<typeof setTimeout>;
    async function read(){
      try{
        const r=await apiFetch(path,{signal:ctrl.signal});
        if(!r.ok)throw Error(r.status===403?'当前账号无权查看复查计划。':'暂时无法读取复查计划。');
        const data=await r.json();
        if(!Array.isArray(data.items) || !data.items.every(readable))throw Error('复查计划响应无效。');
        if(!ctrl.signal.aborted){setItems(data.items);setError('');}
      }catch(e){if(!ctrl.signal.aborted){setItems(null);setError(e instanceof Error?e.message:'读取失败。');}}
      if(!ctrl.signal.aborted)timer=setTimeout(read,5000);
    }
    void read();return ()=>{ctrl.abort();clearTimeout(timer);};
  },[revision]);
  async function cancel(id:string){
    if(cancelling)return;setCancelling(id);
    try{
      const r=await apiFetch(path+'/'+encodeURIComponent(id)+'/cancellations',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
      if(r.status===403 || r.status===401)setItems(null);
      if(!r.ok)throw Error('取消未确认，请核对原计划状态。');
      setRevision(n=>n+1);
    }catch(e){setError(e instanceof Error?e.message:'取消失败。');}finally{setCancelling('');}
  }
  const visible=items?.filter(row=>!brand||brand==='all'||row.brand_id===brand);
  return <section className="dw-surface dw-config-preview" aria-label="复查执行计划"><h2>复查执行计划</h2>
    {error && <p role="alert">{error}</p>}{visible?.map(row=><div key={row.schedule_id}>
      <Link to={'/workspace/p4?brand_id='+encodeURIComponent(row.brand_id)+'&task_id='+encodeURIComponent(row.task_id)}>碧柔复查 · {row.task_id}</Link>
      <p>{new Date(row.due_at).toLocaleString('zh-CN')} · {statusLabels[row.status]}</p>
      {row.status==='SCHEDULED' && <button className="dw-button" disabled={!!cancelling} onClick={()=>void cancel(row.schedule_id)}>取消复查计划</button>}
    </div>)}{visible?.length===0 && <p>当前没有复查计划。</p>}
  </section>;
}
