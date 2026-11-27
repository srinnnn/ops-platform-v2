export type CollectionChannel='mini_program'|'wechat_shop';
export type CollectionStep={phase:'identity'|'catalogue'|'details'|'recheck'|'done'|'error';
  completed?:number;total?:number;unit?:'page'|'code'|'product';error?:string};
export type CollectionProgress=CollectionStep & {channel:CollectionChannel};
export type ReportProgress=(step:CollectionStep)=>void;

// Progress is transient UI information. Never forward credentials, backend bodies or URLs.
export function validStep(value:unknown):value is CollectionStep{
  if(!value||typeof value!=='object')return false;
  const s=value as CollectionStep;
  return ['identity','catalogue','details','recheck','done','error'].includes(s.phase)&&
    (s.completed===undefined||(Number.isSafeInteger(s.completed)&&s.completed>=0))&&
    (s.total===undefined||(Number.isSafeInteger(s.total)&&s.total>=0&&s.completed!==undefined&&s.completed<=s.total))&&
    (s.unit===undefined||['page','code','product'].includes(s.unit));
}

export function progressReporter(token:unknown):ReportProgress{
  return step=>{
    if(typeof token!=='string')return;
    void chrome.runtime.sendMessage({type:'RITUALS_CAPTURE_PROGRESS',token,step}).catch(()=>{});
  };
}
