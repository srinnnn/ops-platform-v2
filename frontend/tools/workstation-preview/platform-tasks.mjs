const source='core_executions';
const id=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const invalid={status:422,body:{error:{code:'VALIDATION_ERROR'}}};
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',dateStyle:'short'});
function validDate(value){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
  const stamp=Date.parse(value);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0,10)===value;
}
export function platformTasks(records,query,summary,owner,authorized){
  for(const [key,value] of query){
    if(query.getAll(key).length!==1)return invalid;
    if(!summary && key==='view' && value==='tasks')continue;
    if(!summary && key==='module_id' && /^P[1-4]$/.test(value))continue;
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
  const cursor=query.get('cursor'),index=cursor?own.findIndex(r=>r.execution_id===cursor):-1;
  if(cursor && index<0)return invalid;
  const visible=own.slice(index+1).filter(r=>inScope(r)&&authorized(r.brand_id,r.application_id));
  const items=visible.slice(0,50).map(({employee_id,...r})=>r);
  return {body:{source,items,next_cursor:visible.length>50?items[49].execution_id:''}};
}
