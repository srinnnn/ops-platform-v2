import {native} from './protocol';

export type WorkRecord={work_id:string;revision:number;updated_at:number;data:Record<string,unknown>;persisted:boolean;previous?:{work_id:string;batch:string}|null};
type Status={pending:boolean;error:string;at?:number};
let record:WorkRecord|undefined,loading:Promise<WorkRecord>|undefined;
let latest:Record<string,unknown>|undefined,version=0,savedVersion=0,running:Promise<void>|undefined,failure='';
const listeners=new Set<(status:Status)=>void>();
function publish(){for(const listener of listeners)listener({pending:version>savedVersion&&!failure,error:failure,at:record?.updated_at});}
export function watchWork(listener:(status:Status)=>void){listeners.add(listener);publish();return ()=>{listeners.delete(listener);};}
function validate(value:WorkRecord){
  if(!value||value.persisted!==true||typeof value.work_id!=='string'||!Number.isInteger(value.revision)||!value.data||typeof value.data!=='object'||Array.isArray(value.data))
    throw new Error('本机工作进度无法读取，请检查组件版本或运行部署检查');
  return value;
}
export function loadWork():Promise<WorkRecord>{
  if(record)return Promise.resolve(record);
  if(!loading)loading=native<WorkRecord>('work_load').then(value=>{record=validate(value);return record;}).catch(error=>{loading=undefined;throw error;});
  return loading;
}
function message(error:unknown){return error instanceof Error&&error.message==='WORKSPACE_CONFLICT'
  ?'另一个核验窗口已更新工作进度，请刷新恢复最新工作，避免覆盖。':error instanceof Error?error.message:'工作进度保存失败';}
export function stageWork(data:Record<string,unknown>){
  if(!record)return;
  if(JSON.stringify(latest??record.data)===JSON.stringify(data))return;
  latest=data;version++;publish();if(!failure)void drain().catch(()=>{});
}
function drain():Promise<void>{
  if(running)return running;
  if(!record||!latest||version===savedVersion)return Promise.resolve();
  const task=(async()=>{
    while(record&&latest&&version>savedVersion){
      const targetVersion=version,data=latest;
      try{
        const result=validate(await native<WorkRecord>('work_save',{work_id:record.work_id,expected_revision:record.revision,data}));
        record=result;savedVersion=targetVersion;failure='';publish();
      }catch(error){failure=message(error);publish();throw new Error(failure);}
    }
  })();
  running=task;
  void task.finally(()=>{running=undefined;publish();if(!failure&&version>savedVersion)void drain().catch(()=>{});}).catch(()=>{});
  return task;
}
export async function flushWork(){
  do{await drain();}while(running||(!failure&&version>savedVersion));
  if(failure)throw new Error(failure);
}
export async function retryWork(){failure='';publish();await flushWork();}
export async function newWork(target_id?:string):Promise<WorkRecord>{
  await flushWork();if(!record)throw new Error('工作进度尚未载入');
  const next=validate(await native<WorkRecord>('work_new',{work_id:record.work_id,expected_revision:record.revision,...(target_id?{target_id}:{})}));
  record=next;latest=undefined;version=0;savedVersion=0;failure='';loading=Promise.resolve(next);publish();return next;
}
