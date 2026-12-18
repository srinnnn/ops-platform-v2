import {useEffect,useState} from 'react';
import {Link,useSearchParams} from 'react-router-dom';
import {ApiError} from '../api/core';
import {readReviewCollection,type ReviewCollection} from '../api/reviewCollections';
import ReviewRecovery from './ReviewRecovery';
import {startNotice} from './reviewStartStatus';
import {useBrowserRegistration,type Registration} from './useBrowserRegistration';
import {CollectionDetail} from './AnfReviewCollectionDetail';
import './employee-review-progress.css';

type Props={actorId:string;brandId:string;taskId:string;expires?:number};
const terminal=new Set(['COMPLETED','CANCELLED','FAILED','INCOMPLETE','BLOCKED']);
// expires on the manual confirmation is the deadline to redeem the challenge.
// Once redeemed, Core's current approval takes precedence over that deadline.
const unconfirmed=(task:ReviewCollection,expired:boolean)=>task.execution_device!=='browser' && task.state==='QUEUED' && expired && (!task.start_status || task.start_status==='MANUAL');
const loginStopped=(task:ReviewCollection)=>task.execution_device!=='browser' && task.state==='AUTH_EXPIRED' && task.collection.state!=='WAITING_LOGIN';
const count=(value:number|null,total:number|null)=>value===null?'':' · '+value+(total===null?'':' / '+total);
export function reviewStep(task:ReviewCollection,expired:boolean,registration?:Registration) {
  const facts=task.collection;
  const notice=startNotice(task,registration);
  if(notice)return notice;
  switch(task.state){
    case 'COMPLETED': return task.review_outcome==='PASS'?'复查通过':task.review_outcome==='FAIL'?'复查完成，发现差异或冲突':'执行完成，结论待核实';
    case 'CANCELLED':return '任务已取消';
    case 'FAILED':return '执行失败，请查看下方详情';
    case 'BLOCKED':return '排期已阻止';
    case 'INCOMPLETE':return '采集不完整，请核对详情';
    case 'ARCHIVE_PENDING':return '正在归档结果';
    case 'VALIDATING':return '正在核验结果';
    case 'UPLOAD_PENDING':return '等待上传结果';
    case 'WAITING_FOR_USER':return '请在员工机上确认';
    case 'AUTH_EXPIRED':return '请检查商家登录状态，再核对原任务';
    case 'QUEUED':return expired?'尚未确认领取，请核对原任务':'等待员工机领取';
    case 'CLAIMED':return '员工机已领取';
  }
  if(facts.state==='WAITING_LOGIN')return '请在商家页面登录，再核对原任务';
  if(task.state!=='RUNNING')return '执行状态待核实';
  if(facts.source_state!=='AVAILABLE')return '员工机正在执行';
  if(facts.state==='COMPLETED')return '采集完成，等待复查结果';
  if(facts.state!=='RUNNING')return '等待采集进度更新';
  const {products,activities}=facts;
  switch(facts.phase){
    case 'WORKBOOK':return '正在读取原表';
    case 'PRODUCTS':return '正在采集商品'+count(products.records,products.total);
    case 'ACTIVITIES':return activities.details_read===null?'正在采集活动'+count(activities.records,activities.total):
      '正在读取活动详情'+count(activities.details_read,activities.details_total);
    case 'ARCHIVE':return '正在整理结果';
  }
}

export function EmployeeReviewProgress({actorId,brandId,taskId,expires}:Props){
  const [task,setTask]=useState<ReviewCollection>();
  const [error,setError]=useState('');
  const [checked,setChecked]=useState(0);
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    let timer:number|undefined,reading=false,done=false;
    async function refresh(){
      if(reading || done || document.hidden || controller.signal.aborted)return;
      window.clearTimeout(timer);
      reading=true;
      try{
        const value=await readReviewCollection({actorId,brandId,view:'employee'},taskId,
          AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]));
        if(controller.signal.aborted)return;
        setTask(value);
        setChecked(Date.now());
        setError('');
        done=terminal.has(value.state) || loginStopped(value) || value.start_status==='EXPIRED' ||
          unconfirmed(value,Boolean(expires && expires<=Date.now()));
      }catch(reason){
        if(controller.signal.aborted)return;
        done=true;
        setTask(undefined);
        setError(reason instanceof ApiError && [401,403,404].includes(reason.status)?
          '无法查看这笔复查，请核对登录账号和品牌权限。':'暂时无法读取进度，重新查看不会再次执行任务。');
      }finally{
        reading=false;
        if(!done && !controller.signal.aborted)timer=window.setTimeout(refresh,3000);
      }
    }
    void refresh();
    document.addEventListener('visibilitychange',refresh);
    return ()=>{controller.abort();window.clearTimeout(timer);document.removeEventListener('visibilitychange',refresh);};
  },[actorId,brandId,taskId,expires,attempt]);
  const expired=Boolean(expires && checked>=expires);
  const registration=useBrowserRegistration(task,actorId);
  const label=error?'进度暂不可用':task?reviewStep(task,expired,registration):'正在核对执行状态…';
  useEffect(()=>{
    const previous=document.title;
    document.title=label+' · 活动复查';
    return ()=>{document.title=previous;};
  },[label]);
  const finished=task && terminal.has(task.state);
  const attention=task && (loginStopped(task) || task.start_status==='EXPIRED' || unconfirmed(task,expired));
  return <>
    <div className="employee-review-progress">
      <strong role="status">{label}</strong>
      {error && <span role="alert">{error}</span>}
      {(error || attention) && <button type="button" onClick={()=>{setError('');setTask(undefined);retry(n=>n+1);}}>重新查看进度</button>}
      {task && !finished && !attention && <span>进度自动更新。上次核对 {new Date(checked).toLocaleTimeString('zh-CN')}</span>}
    </div>
    {task && (finished || attention ? <CollectionDetail task={task} actorId={actorId}/> : <ReviewRecovery task={task}/>)}
  </>;
}

export function ReviewResultPage({actorId}:{actorId:string}){
  const [query]=useSearchParams();
  const brandId=query.get('brand_id')??'',taskId=query.get('task_id')??'';
  return <section className="biore-review">
    <h2>活动复查结果</h2>
    <EmployeeReviewProgress actorId={actorId} brandId={brandId} taskId={taskId}/>
    <Link to="/workspace/history">查看执行记录</Link>
  </section>;
}

const pendingKey='portal:review-result-login';
function resultPath(search:string){
  const params=new URLSearchParams(search);
  const brand=params.get('brand_id')??'', task=params.get('task_id')??'';
  if(!['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'].includes(brand) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(task))return null;
  return '/workspace/review-result?'+new URLSearchParams({brand_id:brand,task_id:task});
}
export function rememberReviewResult(search:string){
  try{
    if(!resultPath(search))sessionStorage.removeItem(pendingKey);
    else sessionStorage.setItem(pendingKey,JSON.stringify({search:resultPath(search)?.split('?')[1],expires:Date.now()+180000}));
  }catch{ /* 登录后仍可从执行记录进入。 */ }
}
export function pendingReviewResult(){
  try{
    const pending=JSON.parse(sessionStorage.getItem(pendingKey)??'null');
    return pending?.expires>Date.now() && typeof pending.search==='string'?resultPath(pending.search):null;
  }catch{return null;}
}
