import {useEffect,useRef,useState} from 'react';
import {coreRequest} from '../api/core';
import {pilotLaunchUrl,pilotScope} from './pilotHandoff';
import {platformTasksChanged} from '../api/platformTasks';
import {attachBrowser,checkBrowser,findBrowser,startStatus,type BrowserChoice} from './rituals/browser';
import RitualsStandard from './rituals/RitualsStandard';
import Results from './rituals/Results';
import {canStart, checkDetail, digest, messageOf, outcomes, phase, request, ritualsApp, scoped, stages, taskId, terminal,
  type Binding,type Scope,type Task} from './rituals/task';
export {ritualsApp} from './rituals/task';

type Shop={shop_id:string;label:string};
type Props=Scope & {suspended?:boolean;actions:string[];onDenied:(e:unknown)=>void;openTask?:string;expectedExecution?:string;initialBatch?:string;onBack?:()=>void};
const hint:Record<string,string>={
  PREPARED:'请在员工电脑登录小程序和微信小店，核对店铺后开始核价。',
  QUEUED:'若浏览器提示，请允许打开员工端，并在授权页确认本次任务。员工端领取后会自动采集。',
  AUTH_EXPIRED:'请在执行电脑重新登录商家后台，保留当前任务。',
  WAITING_FOR_USER:'请在员工端查看需要确认的操作。',
  FAILED:'请在员工端查看失败原因。此任务没有产生已核实的核价报告。',
  BLOCKED:'请在员工端核对设备连接及店铺登录状态。',
  UNKNOWN:'系统将继续核实原任务，请勿重复提交。'
};
function taskName(t:Task){return t.batch_id||t.parameters?.pdf_confirmation?.batch_id||'核价批次 '+t.task_id.slice(-8);}
function statusText(t:Task){
  if(t.execution_state==='EXECUTION_COMPLETED'&&t.file_archive?.state==='VERIFIED'&&['COMPLETED','INCOMPLETE'].includes(t.state)&&t.review_outcome&&Object.hasOwn(outcomes,t.review_outcome))return outcomes[t.review_outcome as keyof typeof outcomes];
  return stages[phase(t)]??'结果待确认';
}
export default function RitualsWorkspace(props:Props){
  if(!props.employee||!props.actions.includes('view'))return <p role="alert">当前账号没有查看核价任务的权限。</p>;
  return <Workspace key={JSON.stringify([props.brandId,props.employee,props.actions,props.openTask,props.expectedExecution])} {...props}/>;
}

function Workspace({brandId,employee,actions,onDenied,openTask,expectedExecution,initialBatch,onBack,suspended=false}:Props){
  const halted=useRef(suspended);halted.current=suspended;
  const query='?'+new URLSearchParams({brand_id:brandId,application_id:ritualsApp});
  const write=!openTask&&actions.includes('execute')&&actions.includes('file.upload');
  const [generation,newBatch]=useState(0);
  const allowed=actions.includes('execute')&&actions.includes('file.upload');
  const [launch,setLaunch]=useState<'checking'|'available'|'unavailable'>('checking');
  const [browser,setBrowser]=useState<BrowserChoice|null>(null);
  const [browserError,setBrowserError]=useState('');
  const [byPlugin,usingPlugin]=useState(false);
  const [capabilityCheck,verify]=useState(0);
  const [shops,setShops]=useState<Shop[]>([]),[shop,setShop]=useState('');
  const [history,setHistory]=useState<Task[]>(),[revision,refresh]=useState(0);
  const [cursor,setCursor]=useState(0),[next,setNext]=useState<number>();
  const [binding,select]=useState<Binding|undefined>(()=>openTask?{id:openTask,execution:expectedExecution}:undefined);
  const [task,setTask]=useState<Task>(),[error,setError]=useState(''),[readError,setReadError]=useState('');
  const [busy,setBusy]=useState(false),[paused,pause]=useState(false),[unknown,uncertain]=useState(false);
  const [source,setSource]=useState<{page:number;image:string}>();
  const [previewError,setPreviewError]=useState(''),[viewing,setViewing]=useState(false);
  const [needsResume,setNeedsResume]=useState(false);
  const [tick,recheck]=useState(0);
  const pending=useRef<AbortController|null>(null);
  const denied=useRef(onDenied);denied.current=onDenied;
  const scope={employee,brandId};
  const checkDevice=!suspended&&allowed&&task&&!task.result&&(canStart(task)||phase(task)==='QUEUED')?task.task_id:'';
  const prepared=Boolean(task&&canStart(task));
  useEffect(()=>{
    setLaunch('checking');setBrowser(null);setBrowserError('');
    if(!checkDevice||!task)return;
    const c=new AbortController();
    const signal=AbortSignal.any([c.signal,AbortSignal.timeout(12000)]);
    async function available(row:Task){
      if(prepared){
        const choice=await findBrowser({employee,brandId},row,signal);
        if(choice){
          if(!c.signal.aborted){setBrowser(choice);setLaunch('available');}
          return;
        }
      }
      const value=await coreRequest<{portable_review_available:boolean}>('/automation/my-review-resources'+query,{signal});
      if(!c.signal.aborted)setLaunch(value?.portable_review_available===true?'available':'unavailable');
    }
    available(task).catch(e=>{
      if(c.signal.aborted)return;
      denied.current(e);setLaunch('unavailable');setBrowserError(messageOf(e));
    });
    return ()=>c.abort();
  },[query,employee,brandId,checkDevice,prepared,capabilityCheck]);
  const storageKey='ops-portal:rituals:'+JSON.stringify([employee,brandId,binding?.id]);
  const routeKey=storageKey+':browser';
  const heading=useRef<HTMLHeadingElement>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  useEffect(()=>{
    if(openTask)return;
    const c=new AbortController(); setReadError('');
    Promise.all([request('pilot-shops'+query,c.signal),request('tasks'+query+'&cursor='+cursor,c.signal)]).then(([directory,rows])=>{
      if(!Array.isArray(directory.items)||!directory.items.every((s:Shop)=>s&&s.shop_id&&typeof s.label==='string')||
        !Array.isArray(rows.items)||!rows.items.every((row:Task)=>scoped(row,{employee,brandId})))
        throw Error('店铺或任务记录与当前账号不符，请重新读取。');
      if(c.signal.aborted)return;
      setShops(directory.items);
      setShop(previous=>directory.items.some((s:Shop)=>s.shop_id===previous)?previous:directory.items.length===1?directory.items[0].shop_id:'');
      setHistory(rows.items);setNext(Number.isSafeInteger(rows.next_cursor)&&rows.next_cursor>cursor?rows.next_cursor:undefined);
    }).catch(e=>{if(!c.signal.aborted){denied.current(e);setReadError(messageOf(e));}});
    return ()=>c.abort();
  },[employee,brandId,query,revision,openTask,cursor]);
  function choose(b?:Binding){
    pending.current?.abort();pending.current=null;setBusy(false);setViewing(false);setSource(undefined);
    setTask(undefined);setBrowser(null);usingPlugin(false);setLaunch('checking');select(b);setError('');setPreviewError('');uncertain(false);pause(false);setNeedsResume(false);
    if(!b){setCursor(0);refresh(n=>n+1);}
  }
  useEffect(()=>{if(binding&&!openTask)heading.current?.focus();},[binding,openTask]);
  useEffect(()=>{
    if(!binding||busy||suspended)return;
    if(!taskId.test(binding.id)){setError('任务编号无效，请从任务列表重新打开。');return;}
    const c=new AbortController();
    let timer:ReturnType<typeof setTimeout>,reads=0,failures=0;
    const poll=async()=>{
      let wait=4000;
      try{
        const row:Task=await request('tasks/'+binding.id,c.signal);
        if(c.signal.aborted)return;
        checkDetail(row,{employee,brandId},binding);
        const notApplied=row.execution_rejection?.outcome==='NOT_APPLIED';
        const waiting=!row.execution_id&&!terminal(row)&&!notApplied&&
          (!!row.dispatch_issued_at||sessionStorage.getItem(storageKey)==='pending');
        const intent=sessionStorage.getItem(routeKey);
        if(terminal(row)||notApplied)sessionStorage.removeItem(routeKey);
        if(row.execution_id&&phase(row)==='QUEUED'&&allowed){
          if(intent){
            usingPlugin(true);
            await attachBrowser({employee,brandId},row,JSON.parse(intent),c.signal);
          }else{
            const status=await startStatus(row,c.signal);
            if(c.signal.aborted)return;
            usingPlugin(status.chrome_rituals_price===true&&status.start_status!=='MANUAL');
          }
        }else if(row.execution_id&&!terminal(row)){
          if(intent)usingPlugin(true);
        }
        if(c.signal.aborted)return;
        if(row.execution_id||terminal(row)||notApplied)sessionStorage.removeItem(storageKey);
        setTask(row);setError('');uncertain(waiting);failures=0;
        setNeedsResume(!waiting&&!row.execution_id&&!row.result&&!row.dispatch_issued_at&&
          ['PREPARED','AWAITING_ORIGINAL'].includes(row.state)&&!canStart(row));
        if(terminal(row)||(!waiting&&!row.execution_id&&['PREPARED','AWAITING_ORIGINAL'].includes(row.state)))return;
        if(waiting)wait=2500;
      }catch(e){
        if(c.signal.aborted)return;
        denied.current(e);setError(messageOf(e));setTask(undefined);
        if(++failures>=3){pause(true);return;}
      }
      if(++reads>=150){pause(true);return;}
      timer=setTimeout(poll,wait);
    };
    pause(false);void poll();
    return ()=>{c.abort();clearTimeout(timer);};
  },[binding,employee,brandId,busy,tick,storageKey,routeKey,allowed,suspended]);
  async function submit(row:Task,resume=false){
    if(suspended||!binding||pending.current||!write||unknown||(!resume&&(!canStart(row)||launch!=='available')))return;
    const c=new AbortController();pending.current=c;setBusy(true);setError('');
    try{
      if(resume){
        const packet=await request('rituals/tasks/'+row.task_id+'/resume',c.signal,undefined,undefined,'POST');
        if(packet.task_id!==row.task_id||packet.standard_sha256!==row.standard_sha256||!Array.isArray(packet.codes)||
          packet.codes.length!==row.parameters?.rows?.length||!packet.codes.every((code:string,i:number)=>code===row.parameters?.rows?.[i].code))
          throw Error('恢复的核价标准与原任务不符，请核对原件。');
      }else{
        if(sessionStorage.getItem(storageKey)==='pending'){uncertain(true);return;}
        if(browser){
          await checkBrowser(scope,row,browser,c.signal);
          c.signal.throwIfAborted();
          sessionStorage.setItem(routeKey,JSON.stringify(browser));usingPlugin(true);
        }
        sessionStorage.setItem(storageKey,'pending');
        const receipt=await request('tasks/'+row.task_id+'/dispatch',c.signal,undefined,undefined,'POST');
        if(c.signal.aborted)return;
        checkDetail(receipt,scope,{...binding,pin:row.standard_sha256,shop:row.shop_id});
        if(!receipt.execution_id)throw Error('派发结果待确认');
        sessionStorage.removeItem(storageKey);
        setTask(receipt);select({...binding,execution:receipt.execution_id});
        window.dispatchEvent(new Event(platformTasksChanged));
        const link=pilotScope(brandId,ritualsApp,row.task_id);
        if(!browser&&!halted.current&&link&&phase(receipt)==='QUEUED'&&!receipt.result)window.location.assign(pilotLaunchUrl(link));
      }
    }catch(e){
      if(!c.signal.aborted){denied.current(e);const pendingDispatch=!resume&&sessionStorage.getItem(storageKey)==='pending';
        uncertain(pendingDispatch);setPreviewError(pendingDispatch?'':messageOf(e));
        if(!resume&&!pendingDispatch)verify(n=>n+1);}
    }finally{if(!c.signal.aborted){pending.current=null;setBusy(false);}}
  }
  async function original(id:string,pin:string,page:number){
    if(pending.current)return;
    const c=new AbortController();pending.current=c;setSource(undefined);setPreviewError('');setViewing(true);
    try{
      const value=await request('rituals/tasks/'+id+'/pdf-sources/'+pin+'/pages/'+page,c.signal);
      if(value.document_sha256!==pin||value.page!==page||typeof value.base64!=='string'||!value.base64.startsWith('iVBORw0KGgo'))
        throw Error('返回的原页与所选文件不符，请重新读取。');
      if(!c.signal.aborted)setSource({page,image:'data:image/png;base64,'+value.base64});
    }catch(e){if(!c.signal.aborted){denied.current(e);setPreviewError(messageOf(e));}}
    finally{if(!c.signal.aborted){pending.current=null;setViewing(false);}}
  }
  const pages=task?.file_archive?.inputs?.state==='VERIFIED'?Object.entries(task.parameters?.pdf_confirmation?.manifest?.selected_pages??{})
    .filter(([pin,numbers])=>digest.test(pin)&&Array.isArray(numbers)&&numbers.every(n=>Number.isSafeInteger(n)&&n>0)):[];
  const selectedShop=shops.find(item=>item.shop_id===shop);
  const current=unknown?'UNKNOWN':task?phase(task):'';
  const browserHint:Record<string,string>={
    PREPARED:'请在同一浏览器登录小程序商城和微信小店，保留两个商品列表页。插件会在后台读取商品，不会修改售价。',
    QUEUED:'请保持中台和两个商品列表页打开，浏览器接单后会自动开始。',
    WAITING_FOR_USER:'请查看插件提示，核对原店铺、登录和网站读取权限。恢复后会继续原任务。',
    AUTH_EXPIRED:'请在原浏览器重新登录两个渠道，核实店铺后将继续原任务。',
    FAILED:'采集未完成，请在原任务查看原因。',BLOCKED:'请核对浏览器插件连接和店铺授权。'
  };
  const plugin=Boolean(browser)||byPlugin;
  const link=!plugin&&allowed&&launch==='available'&&task?.execution_id&&current==='QUEUED'&&!task.result?
    pilotScope(brandId,ritualsApp,task.task_id):null;
  return <section className="rituals-workspace" aria-label="双渠道价格核验">
    <div className="ra-head"><h2 tabIndex={-1} ref={heading}>Rituals 新品核价</h2>
      {!openTask&&(binding?<button className="quiet" disabled={busy} onClick={()=>choose()}>返回核价工作台</button>:
        onBack&&<button className="quiet" onClick={onBack}>切换应用</button>)}</div>
    {!binding&&<>
      {readError&&<p role="alert">{readError} <button className="quiet" onClick={()=>refresh(n=>n+1)}>重新读取</button></p>}
      {!history&&!readError&&<p role="status">正在读取店铺和最近任务…</p>}
      {write&&history&&!shops.length&&<p role="status">还没有可用的双渠道店铺，请联系管理员核对品牌配置。</p>}
      {write&&shops.length>1&&<label>核价店铺 <select value={shop} onChange={e=>setShop(e.target.value)}>
        <option value="">请选择店铺</option>{shops.map(s=><option key={s.shop_id} value={s.shop_id}>{s.label}</option>)}</select></label>}
      {write&&selectedShop&&<p className="ra-shop">{selectedShop.label} · 小程序与微信小店 · 核对在售商品的基础销售价</p>}
    </>}
    {write&&selectedShop&&<div hidden={!!binding}><RitualsStandard key={shop+generation} brand={brandId} shop={shop} initialBatch={generation===0?initialBatch:undefined}
      request={request} onDenied={onDenied} onTask={value=>{
        if(!taskId.test(value.task_id)||!digest.test(value.standard_sha256))throw Error('无法确认标准已保存，请核对最近任务。');
        newBatch(n=>n+1);choose({id:value.task_id,shop,pin:value.standard_sha256});
      }}/></div>}
    {!binding&&history&&<section className="ra-history"><h3>最近核价任务</h3>
      {!history.length&&<p>还没有核价记录。确认标准后可在这里继续原任务。</p>}
      {history.map(row=><div className="ra-head" key={row.task_id}>
        <div><strong>{taskName(row)}</strong><small>{row.created_at&&Number.isFinite(Date.parse(row.created_at))?new Date(row.created_at).toLocaleString('zh-CN'):''} · {statusText(row)}</small></div>
        <button className="quiet" onClick={()=>choose({id:row.task_id,shop:row.shop_id,pin:row.standard_sha256,execution:row.execution_id})}>查看任务 {row.task_id.slice(-8)}</button>
      </div>)}
      {cursor>0&&<button className="quiet" onClick={()=>setCursor(0)}>回到最新任务</button>}
      {next!==undefined&&<button className="quiet" onClick={()=>setCursor(next)}>查看更早记录</button>}
    </section>}
    {binding&&<>
      {error&&<p role="alert">{error}</p>}
      {!task&&!error&&<p role="status">正在核对原任务…</p>}
      {task&&<><h3>{taskName(task)}</h3>
        {!task.result&&<div className="ra-stage">
          <strong role="status">{busy?'正在核实提交结果…':unknown?'结果待确认':plugin&&current==='QUEUED'?'等待浏览器接单':plugin&&current==='CLAIMED'?'浏览器已接单':statusText(task)}</strong>
          {browser&&prepared&&<p>采集浏览器 · {browser.device_name}</p>}
          <p>{(plugin?browserHint[current]:undefined)??hint[current]??(terminal(task)?'请查看任务记录。':'请保留原任务，系统会自动核对进度。')}</p>
          {checkDevice&&!byPlugin&&launch==='checking'&&<p role="status">正在核对采集授权…</p>}
          {checkDevice&&!byPlugin&&launch==='unavailable'&&<p role="alert">{browserError||'未找到可接单的浏览器或员工端。请核对插件连接、两个商家网站的授权和品牌权限。已确认的标准会保留。'} <button className="quiet" onClick={()=>verify(n=>n+1)}>重新核对</button></p>}
          {link&&<a className="ra-launch" href={pilotLaunchUrl(link)}>打开员工端继续核价</a>}
          {write&&!unknown&&canStart(task)&&launch==='available'&&<button disabled={busy||viewing} onClick={()=>submit(task)}>开始双渠道核价</button>}
          {write&&needsResume&&<button disabled={busy||viewing} onClick={()=>submit(task,true)}>恢复原任务并核对标准</button>}
        </div>}
        {task.result&&<Results task={task} download={actions.includes('file.download')} onDenied={onDenied}/>}
        {pages.length>0&&<section className="ra-original"><h3>核价原文</h3>
          <div className="rituals-archive-pages">{pages.map(([pin,numbers],i)=>numbers.map(n=>
            <button key={pin+n} className="quiet" disabled={viewing||busy} onClick={()=>original(task.task_id,pin,n)}>查看原文 {i+1} 第 {n} 页</button>))}</div>
          {viewing&&<p role="status">正在读取原页…</p>}
          {source&&<img className="rituals-archive-page" alt={'核价原文第 '+source.page+' 页'} src={source.image}/>}
        </section>}
      </>}
      {previewError&&<p role="alert">{previewError}</p>}
      {paused&&<p>暂时无法继续核实，请保留原任务。 <button className="quiet" onClick={()=>recheck(n=>n+1)}>核对原任务</button></p>}
    </>}
  </section>;
}
