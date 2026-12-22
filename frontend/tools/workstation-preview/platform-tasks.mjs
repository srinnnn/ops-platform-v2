const source='core_executions';
const id=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const invalid={status:422,body:{error:{code:'VALIDATION_ERROR'}}};
const statusStates={
  scheduled:['SCHEDULED'],pending:['SCHEDULED','QUEUED'],
  running:['CLAIMED','RUNNING','UPLOAD_PENDING','VALIDATING'],waiting:['WAITING_FOR_USER','AUTH_EXPIRED'],
  completed:['EXECUTION_COMPLETED'],failed:['FAILED'],unknown:['OUTCOME_UNKNOWN'],
  cancelling:['CANCEL_REQUESTED','CLEANUP_PENDING'],cancelled:['CANCELLED'],expired:['EXPIRED'],
};
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',dateStyle:'short'});
function validDate(value){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
  const stamp=Date.parse(value);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0,10)===value;
}
export function platformTasks(records,query,summary,owner,authorized,brands=[]){
  const taskView=query.get('view')==='tasks',search=query.get('q')?.trim();
  for(const [key,value] of query){
    if(query.getAll(key).length!==1)return invalid;
    if(!summary && key==='view' && value==='tasks')continue;
    if(!summary && key==='module_id' && /^P[1-4]$/.test(value))continue;
    if(!summary && key==='include_counts' && taskView && (value==='false'||(value==='true'&&!query.has('cursor'))))continue;
    if(!summary && key==='status' && Object.hasOwn(statusStates,value))continue;
    if(!summary && key==='q' && search && [...search].length<=100)continue;
    if(['brand_id','application_id',...(summary?[]:['cursor'])].includes(key)){
      if(!id.test(value))return invalid;
    }else if(!summary || !['from','to'].includes(key))return invalid;
  }
  const brand=query.get('brand_id');
  if(!summary && brand && !authorized(brand,query.get('application_id'))){
    return {status:403,body:{error:{code:'PERMISSION_DENIED'}}};
  }
  const inScope=r=>(!query.has('module_id') || r.module_id===query.get('module_id')) &&
    (!query.has('brand_id') || r.brand_id===query.get('brand_id')) &&
    (!query.has('application_id') || r.application_id===query.get('application_id'));
  if(summary){
    const from=query.get('from'),to=query.get('to');
    if(!validDate(from)||!validDate(to)||from>to)return invalid;
    const grouped=new Map();
    let total=0;
    for(const r of records.filter(inScope)){
      const date=day.format(new Date(r.created_at));
      if(date<from||date>to)continue;
      const {brand_id,application_id,state}=r,key=JSON.stringify([brand_id,application_id,state]);
      const group=grouped.get(key)??{brand_id,application_id,state,count:0};
      group.count++;total++;grouped.set(key,group);
    }
    return {body:{source,items:[...grouped.keys()].sort().map(key=>grouped.get(key)),total,from,to}};
  }
  const own=records.filter(r=>r.employee_id===owner).sort((a,b)=>b.created_at.localeCompare(a.created_at)||b.execution_id.localeCompare(a.execution_id));
  const canRead=r=>inScope(r)&&authorized(r.brand_id,r.application_id);
  // Resolve the latest visible attempt before applying the cursor, status or search.
  const seen=new Set();
  const rows=taskView?own.filter(r=>{
    if(!canRead(r))return false;
    if(!r.task_id)return true;
    const key=JSON.stringify([r.brand_id,r.module_id,r.application_id,r.task_id]);
    if(seen.has(key))return false;
    seen.add(key);
    return true;
  }):own;
  const cursor=query.get('cursor'),index=cursor?rows.findIndex(r=>r.execution_id===cursor):-1;
  if(cursor && index<0)return invalid;
  const remaining=rows.slice(index+1);
  const visible=taskView?remaining:remaining.filter(canRead);
  const states=statusStates[query.get('status')],term=search?.toLowerCase();
  const matches=visible.filter(r=>{
    if(states && !states.includes(r.state))return false;
    if(!term)return true;
    const brandName=brands.find(b=>b.brand_id===r.brand_id)?.name;
    return [r.task_id,r.execution_id,r.display_name,brandName].some(value=>value?.toLowerCase().includes(term));
  });
  const items=matches.slice(0,50).map(({employee_id,...r})=>r);
  const body={source,items,next_cursor:matches.length>50?items[49].execution_id:''};
  if(query.get('include_counts')==='true'){
    body.counts={all:visible.length};
    for(const group of ['pending','running','waiting','failed']){
      body.counts[group]=visible.filter(r=>statusStates[group].includes(r.state)).length;
    }
  }
  return {body};
}
