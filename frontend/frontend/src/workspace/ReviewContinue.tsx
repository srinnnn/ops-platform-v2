import {useState} from 'react';
import {correctNotice,readReviewSubmission,renewReviewSetting,type ReviewScope} from './reviewTaskSubmission';
import TaskNotificationFields,{type RecipientChoice} from './TaskNotificationFields';
import type {ComputerIntent} from './ReviewComputerChoice';

type Props={
  scope:ReviewScope;taskId:string;intent?:ComputerIntent;busy:boolean;step?:'notification'|'name';
  resume:(prepare:(signal:AbortSignal)=>Promise<void>,manualKey?:string)=>void;
};

export default function ReviewContinue({scope,taskId,intent,busy,step,resume}:Props){
  const [choice,select]=useState<RecipientChoice>();
  const [time,setTime]=useState('');
  const [skip,setSkip]=useState(false);
  const [manual,agree]=useState(false);
  let value;
  try{value=readReviewSubmission(scope);}catch{return <p role="alert">原设置无法读取，请保留当前页面，勿重复提交。</p>;}
  if(!value||value.task_id!==taskId)return null;
  const item=value.notification;
  const edit=step==='notification'&&item;
  const needsManual=value.computerPending&&(!intent||intent.key!==value.key||intent.taskId!==taskId);
  const due=item?.preference.remind_at?value.due:null;
  const valid=!due||(Date.parse(time)>Date.now()&&Date.parse(time)<=Date.parse(due));
  async function prepare(signal:AbortSignal){
    if(step==='name')await renewReviewSetting(scope,taskId,step,signal);
    if(edit){
      if(!skip&&(!choice||!valid))throw Error('请重新核对接收人和提醒时间。');
      await correctNotice(scope,taskId,edit.operationId,skip?null:{enabled:true,...choice!,
        ...(due?{remind_at:new Date(time).toISOString()}:{})},signal);
    }
  }
  return <fieldset className="dw-task-scope" disabled={busy}>
    <legend>继续原任务</legend>
    {edit&&<>
      <p>原提醒未保存，请重新核对接收人。未重新勾选的同事不会收到通知。</p>
      <label><input type="checkbox" checked={skip} onChange={e=>setSkip(e.target.checked)}/>本次不发送飞书通知</label>
      {!skip&&<>
        <TaskNotificationFields scheduledReview={Boolean(value.due)} employee={scope.employee_id} brand={scope.brand_id} app={scope.application_id} allowed onSelection={select}/>
        {due&&<label>新的提醒时间（不得晚于计划执行时间）<input type="datetime-local" value={time} onChange={e=>setTime(e.target.value)}/></label>}
      </>}
    </>}
    {needsManual&&<>
      <p>原页面的电脑确认已失效。继续只补齐原任务设置，不会新增电脑登记。若此前登记已生效，原电脑仍会执行。</p>
      <label><input type="checkbox" checked={manual} onChange={e=>agree(e.target.checked)}/>我确认手动继续原任务</label>
    </>}
    <button className="dw-button" type="button" disabled={Boolean(needsManual&&!manual||edit&&!skip&&(!choice||!valid))}
      onClick={()=>resume(prepare,needsManual?value.key:undefined)}>{step?'重新保存任务设置':'核对并继续原任务'}</button>
  </fieldset>;
}
