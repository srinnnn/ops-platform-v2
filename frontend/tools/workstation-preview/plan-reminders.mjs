import {randomUUID} from 'node:crypto';
import {readFileSync, writeFileSync, renameSync} from 'node:fs';

const attention = {
  BLOCKED:'计划执行受阻，请检查当前授权。',
  FAILED:'任务执行失败，请查看结果。',
  UNKNOWN:'执行结果待核实，请检查原任务。',
};
function invalid() { throw Object.assign(new Error('请核对计划编号和提醒时间。'),{status:422}); }

export function createPlanReminders({storePath,owner}) {
  if(typeof owner!=='string'||!owner.trim()) invalid();
  // All operations are synchronous in the single preview server process.
  function read() {
    try { return JSON.parse(readFileSync(storePath,'utf8')); }
    catch(error) { if(error.code==='ENOENT') return {schedules:[],receipts:[]}; throw error; }
  }
  function write(data) {
    writeFileSync(storePath+'.tmp',JSON.stringify(data),{flush:true,mode:0o600});
    renameSync(storePath+'.tmp',storePath);
  }
  function record(planId,remindAt) {
    if(typeof planId!=='string'||!planId.trim()) invalid();
    const clear=remindAt==null||remindAt==='';
    if(!clear && (typeof remindAt!=='string'||!/(Z|[+-]\d\d:\d\d)$/.test(remindAt)||!Number.isFinite(Date.parse(remindAt)))) invalid();
    const data=read();
    data.schedules=data.schedules.filter(row=>row.owner!==owner||row.planId!==planId);
    if(!clear) data.schedules.push({owner,planId,remindAt:new Date(remindAt).toISOString()});
    write(data);
  }
  function deliver(plans,now=Date.now()) {
    const time=new Date(now),data=read(),added=[];
    function send(plan,kind,message) {
      if(data.receipts.some(row=>row.owner===owner && row.planId===plan.id && row.kind===kind))return;
      const receipt={id:randomUUID(),owner,planId:plan.id,brand:plan.brand,kind,message,channel:'IN_APP',deliveredAt:time.toISOString()};
      data.receipts.push(receipt);added.push(receipt);
    }
    for(const plan of plans) {
      if(plan.owner!==owner||plan.status==='CANCELLED')continue;
      const setting=data.schedules.find(row=>row.owner===owner && row.planId===plan.id);
      if(setting && ['SCHEDULED','AWAITING_APPROVAL'].includes(plan.status) && Date.parse(setting.remindAt)<=time.valueOf() && Date.parse(setting.remindAt)<=Date.parse(plan.dueAt))
        send(plan,'SCHEDULED','计划执行时间为 '+plan.dueAt+'。');
      if(Object.hasOwn(attention,plan.status))send(plan,plan.status,attention[plan.status]);
    }
    if(added.length)write(data);
    return added;
  }
  return {record,deliver,list:()=>read().receipts.filter(row=>row.owner===owner).reverse()};
}
