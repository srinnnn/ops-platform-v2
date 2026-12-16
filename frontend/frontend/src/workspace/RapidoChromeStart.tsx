import {OriginalCollectionLink} from './OriginalReviewEntry';
import {useEffect, useRef, useState} from 'react';
import {chromeDevices, type ReviewComputer} from '../api/anfReviewStart';
import {ApiError, coreRequest} from '../api/core';

const scope = {brand_id:'842552234f8c9496f6c55ba2359ae221', application_id:'p4-rapido-review'};
const path = '/automation/my-review-starts';
const id = /^[a-zA-Z0-9_-]{1,128}$/;
type Task = {
  tool:string; operation:string; employee_id:string; shop_id:string; brand_id:string; application_id:string;
  task_id:string; execution_id?:string; state:string; scheduled_for?:string; schedule_id?:string;
  result?:unknown; capture_sha256?:string; parameters?:{coupon_ids?:string[]};
};
type Props = {task:Task; employee:string; disabled:boolean; manualUrl?:string};
type Approval = {
  binding_id:string; resource_generation:number; task_id:string; execution_id:string;
  brand_id:string; application_id:string; chrome_rapido_coupon:true; scheduled_reviews?:true; due_at?:string;
};
const messages = {
  AUTO:'本单已登记自动采集，等待指定浏览器领取。请保持 Chrome 运行。',
  STORE_BUSY:'同店有任务正在执行，本单排队等候，无需再次授权。',
  AUTHORIZED:'本单已授权，请在原设备继续。',
  EXPIRED:'本单授权已过期，请核对原任务状态。',
  UNAVAILABLE:'暂时无法确认本单授权，正在核实。请勿重复提交。',
  MANUAL:'',
};
type Status = keyof typeof messages;
type View = {status:Status|'CHECKING'; devices?:ReviewComputer[]; chromeDisabled?:boolean};

export function isRapidoCouponShop(shop:Pick<Task,'brand_id'|'application_id'|'shop_id'|'tool'>) {
  return shop.tool==='rapido' && shop.brand_id===scope.brand_id &&
    shop.application_id===scope.application_id && shop.shop_id==='sit-rapido-review';
}

export function isRapidoCoupon(task:Task, employee:string) {
  return task.employee_id===employee && task.operation==='coupon' && isRapidoCouponShop(task);
}

function matches(value:Record<string,unknown>, body:Approval) {
  return value && Object.keys(value).length===Object.keys(body).length &&
    Object.entries(body).every(([key, expected])=>key==='due_at'
      ? typeof value[key]==='string' && Date.parse(value[key])===Date.parse(body.due_at??'')
      : value[key]===expected);
}
function keyOf(d:ReviewComputer) {
  return [d.binding_id, d.resource_id, d.resource_generation, d.device_name].join(':');
}

export const expiredPickup = '本单预约采集已过期，系统不会再自动领取。请核对原任务记录，仍需采集时重新预约。';

export default function RapidoChromeStart({task, employee, disabled, manualUrl}:Props) {
  if (!isRapidoCoupon(task,employee) || task.result || task.capture_sha256 || !task.execution_id ||
      !id.test(task.execution_id) || !/^[a-f0-9]{32}$/.test(task.task_id) ||
      !['QUEUED','SCHEDULED'].includes(task.state)) return null;
  const due=task.scheduled_for;
  if ((task.state==='SCHEDULED' || task.schedule_id!==undefined || due!==undefined) &&
      (!task.schedule_id || !id.test(task.schedule_id) || !due || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(due) ||
       !Number.isFinite(Date.parse(due)))) return <p role="status">原预约时间尚未核实，暂不能授权。</p>;
  return <ApprovalForm key={JSON.stringify([employee,task.task_id,task.execution_id,task.schedule_id,due])}
    employee={employee} task={task.task_id} execution={task.execution_id} due={due} disabled={disabled}
    scheduled={task.state==='SCHEDULED'} coupons={task.parameters?.coupon_ids} manualUrl={manualUrl}/>;
}

function ApprovalForm({employee,task,execution,due,disabled,coupons,scheduled,manualUrl}:{
  employee:string; task:string; execution:string; due?:string; disabled:boolean; coupons?:string[]; scheduled:boolean; manualUrl?:string;
}) {
  const [view, setView] = useState<View>({status:'CHECKING'});
  const [selected, choose] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [version, reload] = useState(0);
  const active = useRef<AbortController|null>(null);
  const attempt = useRef<Approval|null>(null);
  const statusPath = path+'/'+execution;

  async function status(signal:AbortSignal) {
    const value = await coreRequest<{execution_id:string;task_id:string;start_status:Status;chrome_rapido_coupon?:boolean}>(statusPath,{signal});
    if (value?.execution_id!==execution || value.task_id!==task || !Object.hasOwn(messages,value.start_status))
      throw Error();
    return value;
  }
  async function devices(signal:AbortSignal) {
    const rows = await chromeDevices(employee,signal,scope);
    return rows.filter(row=>!due || row.scheduled_reviews===true && Date.parse(row.expires_at)>Date.parse(due));
  }
  useEffect(()=>()=>active.current?.abort(),[]);
  useEffect(()=>{
    if (busy) return;
    const controller = new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function read() {
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]);
      let next:View={status:'UNAVAILABLE'};
      try {
        // An uncertain write can only be reconciled against the exact original device.
        const body=attempt.current;
        if (body) {
          const query=new URLSearchParams({binding_id:body.binding_id,resource_generation:String(body.resource_generation)});
          try {
            const reply=await coreRequest<Record<string,unknown>>(statusPath+'?'+query,{signal});
            if (!matches(reply,body)) throw Error();
            next={status:'AUTO'};
          } catch (error) {
            if (!(error instanceof ApiError && error.status===404 && error.code==='RESOURCE_NOT_FOUND')) throw error;
          }
        }
        const {start_status:current,chrome_rapido_coupon}=await status(signal);
        if (current==='MANUAL' && next.status!=='AUTO') {
          next={status:'MANUAL',chromeDisabled:true};
          if(chrome_rapido_coupon===true) {
            try { next={status:current,devices:await devices(signal)}; }
            catch(error) {
              if (!(error instanceof ApiError && [403,404].includes(error.status))) next={status:'UNAVAILABLE'};
            }
          }
        } else if (current!=='MANUAL') next={status:current};
        if (!controller.signal.aborted && body && next.status!=='UNAVAILABLE' &&
            !(current==='MANUAL' && next.status==='AUTO')) attempt.current=null;
      } catch {
        // A failed authorization read never enables either launch route.
        next={status:'UNAVAILABLE'};
      }
      if (controller.signal.aborted || active.current) return;
      setView(next);
      choose(value=>next.devices?.some(d=>keyOf(d)===value)?value:'');
      if (next.status!=='EXPIRED') timer=setTimeout(read,5000);
    }
    void read();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[statusPath,task,employee,due,busy,version]);

  async function approve() {
    if (!selected || active.current || disabled || view.status!=='MANUAL' || attempt.current ||
        (due && (!scheduled || Date.parse(due)<=Date.now()))) return;
    const controller=new AbortController();
    active.current=controller;
    setBusy(true);
    setNotice('');
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(12000)]);
    try {
      const current=await status(signal);
      if (current.start_status!=='MANUAL'||current.chrome_rapido_coupon!==true) return;
      const device=(await devices(signal)).find(d=>keyOf(d)===selected);
      if (!device || (due && Date.parse(due)<=Date.now())) {
        setNotice('原浏览器已离线或授权发生变化，请重新选择。');
        return;
      }
      const body:Approval={...scope,binding_id:device.binding_id,resource_generation:device.resource_generation,
        task_id:task,execution_id:execution,chrome_rapido_coupon:true,...(due?{scheduled_reviews:true,due_at:due}:{})};
      signal.throwIfAborted();
      attempt.current=body;
      const response=await coreRequest<Record<string,unknown>>(path,{method:'POST',body,signal});
      if (!matches(response,body)) throw Error();
    } catch (error) {
      if (!controller.signal.aborted) setNotice(error instanceof ApiError && error.code==='REVIEW_START_OUTSIDE_LOGIN'
        ? '登录授权早于原预约时间结束，请在原浏览器重新登录并核对。'
        : '本次授权尚未确认，请先核对原任务。');
    } finally {
      active.current=null;
      if (!controller.signal.aborted) {
        choose('');
        setView({status:'CHECKING'});
        setBusy(false);
        reload(n=>n+1);
      }
    }
  }

  if (busy || view.status==='CHECKING') return <p role="status">正在核对本单授权…</p>;
  if (view.status==='EXPIRED'&&due) return <p role="status">{expiredPickup}</p>;
  if (view.status!=='MANUAL') return <p role="status">{view.status==='AUTO'&&due&&scheduled
    ? '本单已登记预约采集，请在 '+new Date(due).toLocaleString('zh-CN')+' 保持指定浏览器运行。'
    : messages[view.status]}</p>;
  const manual=manualUrl&&!disabled&&!scheduled&&!selected&&!attempt.current
    ? <OriginalCollectionLink href={manualUrl}/> : null;
  if(view.chromeDisabled) return <><p role="status">本单暂未开通 Chrome 采集。{scheduled?'请到预约时间后核对本单。':''}</p>{manual}</>;
  if (due && (!scheduled || Date.parse(due)<=Date.now())) return <><p role="status">原预约时间已到，请核对本单进度。</p>{manual}</>;
  return <fieldset disabled={disabled} className="daily-inputs">
    <legend>本单 Chrome 采集</legend>
    <p>登录商家后台后，请在 Chrome 插件中选择「Rapido 优惠券」并授权。插件会翻页查找编号，只读取本单的优惠券详情。采集后仍需逐券人工复核。</p>
    {Array.isArray(coupons)&&coupons.length>0&&<p>本单共 {coupons.length} 张券</p>}
    {due&&<p>按原预约时间 {new Date(due).toLocaleString('zh-CN')} 采集，需保持浏览器运行。</p>}
    {view.devices?.length ? <>
      <label>采集浏览器<select value={selected} onChange={event=>{choose(event.target.value); setNotice('');}}>
        <option value="">请选择本人的浏览器</option>
        {view.devices.map(d=><option key={keyOf(d)} value={keyOf(d)}>{d.device_name}（设备尾号 {d.resource_id.slice(-6)}）</option>)}
      </select></label>
      <button type="button" className="dw-button" disabled={!selected} onClick={()=>void approve()}>确认仅授权本单采集</button>
    </> : <p role="status">{due?'暂无授权覆盖原预约时间的浏览器。':'暂无已就绪的浏览器。'}连接后会自动更新。</p>}
    {notice&&<p role="status">{notice}</p>}
    {manual}
  </fieldset>;
}
