import type {Recovery} from '../api/reviewCollections';

type Item={task_id:string;shop_id?:string;state:string;recovery?:Recovery};

export const emptyFilters={shop:'',task:'',device:'',held:''};
const needsCheck=new Set(['FAILED','UNKNOWN','INCOMPLETE','OUTCOME_UNKNOWN','CANCEL_REQUESTED','CANCELLED','QUARANTINED','CLEANUP_PENDING']);
export function recoveryLabel(item:Item){
  const r=item.recovery;
  if(!r)return '未知';
  if(r.store_held)return needsCheck.has(r.state||item.state)?'待核实':'占用中';
  if(r.recovery_mode==='MANUAL' && (r.state||item.state)==='CANCELLED')return '人工取消';
  return r.recovery_mode==='AUTO'?'自动释放':r.recovery_mode==='MANUAL'?'人工解锁':'未占用';
}
export const seconds=(value:number)=>value.toLocaleString('zh-CN',{maximumFractionDigits:3})+' 秒';
export function recoveryTime(r?:Recovery){
  return r && !r.store_held && r.state!=='CANCELLED' && r.recovery_mode!=='NONE'?r.recovery_seconds:undefined;
}
function pageRecovery(rows:Item[]){
  const durations=rows.flatMap(item=>recoveryTime(item.recovery)??[]);
  const known=rows.filter(item=>item.recovery).length;
  const count=(name:string)=>known?rows.filter(item=>recoveryLabel(item)===name).length:'未知';
  return <>自动释放 {count('自动释放')}，人工解锁 {count('人工解锁')}，待核实 {count('待核实')}。
    {rows.some(item=>recoveryLabel(item)==='人工取消')&&<>人工取消 {count('人工取消')}。</>}
    {known<rows.length&&<>{rows.length-known} 条缺少占用记录，未计入统计。</>}
    {durations.length?<>从确认停止到解锁平均用时 {seconds(durations.reduce((sum,n)=>sum+n,0)/durations.length)}（仅含有记录的 {durations.length} 条）。</>:'暂无可核实的解锁耗时。'}</>;
}

export function filterRecovery<T extends Item>(items:T[],filters:typeof emptyFilters){
  return items.filter(item=>
    (item.shop_id??'').toLowerCase().includes(filters.shop.trim().toLowerCase()) &&
    item.task_id.toLowerCase().includes(filters.task.trim().toLowerCase()) &&
    (item.recovery?.device_suffix??'').toLowerCase().endsWith(filters.device.trim().toLowerCase()) &&
    (!filters.held||filters.held===(item.recovery?.store_held===true?'held':item.recovery?'free':'unknown')));
}

export function RecoveryFilters({filters,filter,items,rows,loaded=false}:{
  filters:typeof emptyFilters;filter:(value:typeof emptyFilters)=>void;items:Item[];rows:Item[];loaded?:boolean;
}){
  return <>
        <div className="area-demo-filters" role="group" aria-label="仅筛选本页任务">
          <label>店铺编号<input value={filters.shop} onChange={e=>filter({...filters,shop:e.target.value})}/></label>
          <label>任务编号<input value={filters.task} onChange={e=>filter({...filters,task:e.target.value})}/></label>
          <label>电脑尾号<input value={filters.device} maxLength={6} onChange={e=>filter({...filters,device:e.target.value})}/></label>
          <label>占用状态<select value={filters.held} onChange={e=>filter({...filters,held:e.target.value})}>
            <option value="">全部</option><option value="held">占用中</option><option value="free">未占用</option><option value="unknown">未知</option>
          </select></label>
          <button type="button" onClick={()=>filter(emptyFilters)}>清空本页筛选</button>
        </div>
        <p className="business-operations-note" role="status">筛选和恢复统计仅限{loaded?'已加载的任务':'当前页'}，显示 {rows.length} / {items.length} 条。
          {rows.length>0&&pageRecovery(rows)}</p>
  </>;
}
