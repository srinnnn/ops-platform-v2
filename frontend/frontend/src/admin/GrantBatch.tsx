import React, {useEffect,useRef,useState} from 'react';
import {coreAll} from '../api/core';
import {operationReceiptsEnabled} from '../api/operations';
import {useMutation} from './OperationGuard';
import {preflightGrants,type GrantCheck} from './grantPreflight';

type Row = Record<string,any>;
const labels:Record<string,string> = {view:'查看',read:'读取',create:'创建',edit:'编辑',execute:'执行',download:'下载',export:'导出',upload:'上传'};
const enc=encodeURIComponent;
function rejectionReason(code?:string) {
  switch(code) {
    case 'REVISION_CONFLICT': return '未生效。授权信息有冲突，请重新核对授权范围。';
    case 'OPERATION_GATE_OCCUPIED': return '未生效。请先到“我的操作”核对上一笔操作。';
    case 'PARENT_MEMBERSHIP_REQUIRED': return '未生效。请核对该员工的品牌和板块成员资格。';
    case 'BRAND_NOT_ENABLED': return '未生效。请核对该品牌是否已开通此应用。';
    case 'PERMISSION_DENIED': return '未生效。请核对员工和品牌的启用状态及操作权限，必要时联系管理员。';
    default: return '未生效。请按上方提示处理后重新核对授权范围。';
  }
}

function choices(title:string, rows:Row[], key:string, ids:string[], change:(ids:string[])=>void, single=false) {
  return <fieldset><legend>{title}（已选 {ids.length}）</legend>
    {rows.map(row=><label key={row[key]}><input type="checkbox" checked={ids.includes(row[key])}
      disabled={single && ids.length===1 && !ids.includes(row[key])}
      onChange={event=>change(event.target.checked?[...ids,row[key]]:ids.filter(id=>id!==row[key]))}/>
      {row.name}{rows.some(other=>other!==row && other.name===row.name)?' · '+row[key]:''}</label>)}
  </fieldset>;
}
export default function GrantBatch({employees,brands,apps}:{employees:Row[];brands:Row[];apps:Row[]}) {
  const mutation=useMutation();
  const [people,setPeople]=useState<string[]>([]), [companies,setCompanies]=useState<string[]>([]), [tools,setTools]=useState<string[]>([]);
  const [action,setAction]=useState(''), [start,setStart]=useState(''), [end,setEnd]=useState(''), [reason,setReason]=useState('');
  const [checks,setChecks]=useState<GrantCheck[]>([]), [notice,setNotice]=useState(''), [working,setWorking]=useState(false);
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  const selectedApps=apps.filter(a=>tools.includes(a.application_id));
  const actions:string[]=(selectedApps[0]?.actions??[]).filter((x:string)=>selectedApps.every(a=>a.actions.includes(x)));
  const targets=people.flatMap(employeeId=>companies.flatMap(brandId=>tools.map(appId=>({employeeId,brandId,appId,action}))));
  const eligible=checks.filter(c=>c.status==='eligible');
  const startsAt=Date.parse(start),expiresAt=end?Date.parse(end):null;
  const locked=working||mutation.busy||mutation.unknown;
  const badRange=expiresAt!==null && !(expiresAt>Math.max(Date.now(),startsAt));
  const ready=targets.length>0 && actions.includes(action) && Number.isFinite(startsAt) && !badRange && !!reason.trim();
  const name=(rows:Row[],key:string,id:string)=>{
    const label=rows.find(r=>r[key]===id)?.name;
    if (!label) return id;
    return rows.filter(row=>row.name===label).length>1 ? label+' · '+id : label;
  };
  async function run(confirm:boolean) {
    if (locked || !ready || active.current) return;
    const controller=new AbortController(), signal=controller.signal;
    active.current=controller;
    setWorking(true);
    setNotice('正在逐项核对授权条件…');
    try {
      if (!confirm) {
        const results=await preflightGrants(targets,startsAt,expiresAt,signal);
        if(!signal.aborted) {setChecks(results);setNotice('仅提交符合条件的项目，不自动开通成员资格。');}
        return;
      }
      for (const [index,item] of eligible.entries()) {
        signal.throwIfAborted();
        const [fresh]=await preflightGrants([item],startsAt,expiresAt,signal);
        signal.throwIfAborted();
        const update=(result:GrantCheck)=>setChecks(previous=>previous.map(c=>c===item?result:c));
        if (fresh.status!=='eligible'||!fresh.revision||!fresh.moduleId||fresh.moduleId!==item.moduleId) {
          update({...item,status:'unknown',reason:fresh.status==='eligible'?'应用信息有变化，请重新核对':fresh.reason});
          continue;
        }
        const {employeeId,brandId,appId}=item;
        const path='/employees/'+enc(employeeId)+'/grants';
        let verified=false;
        setNotice('正在保存并核对第 '+(index+1)+' 项，共 '+eligible.length+' 项…');
        const result=await mutation.run('grants',path,'POST',{brand_id:brandId,module_id:fresh.moduleId,application_id:appId,
          role_id:null,actions:[action],starts_at:new Date(startsAt).toISOString(),
          expires_at:expiresAt===null?null:new Date(expiresAt).toISOString(),expected_revision:fresh.revision,reason:reason.trim()},async receipt=>{
          const rows=await coreAll<Row>(path+'?brand_id='+enc(brandId));
          if(!receipt.grant_id || !rows.some(row=>row.grant_id===receipt.grant_id && row.employee_id===employeeId &&
            row.brand_id===brandId && row.application_id===appId && row.module_id===fresh.moduleId && row.status==='ACTIVE' &&
            row.actions?.length===1 && row.actions[0]===action && row.revision===receipt.revision &&
            Date.parse(row.starts_at)===startsAt && (expiresAt===null?row.expires_at===null:Date.parse(row.expires_at)===expiresAt)))
              throw Error('授权结果待确认');
          verified=true;
          if(!signal.aborted) update({...item,status:'alreadyGranted',reason:'已保存并核对授权记录'});
        });
        signal.throwIfAborted();
        if(!verified) {
          const reason=result?.outcome==='NOT_APPLIED' ? rejectionReason(result.code) : '结果待确认，请核对本次操作记录';
          update({...item,status:'unknown',reason});
          setNotice('已暂停提交。请先核对上方操作结果。');
          return;
        }
        if(operationReceiptsEnabled()) {setNotice('请在“我的操作”确认本项。离开本页后，剩余项目需重新选择并核对。');return;}
      }
      setNotice('已核对本次处理结果，请查看下方明细。');
    } catch {
      if(!signal.aborted) setNotice('暂时无法完成核对，请查看操作记录后重新核对。');
    } finally {
      active.current=null;
      if(!signal.aborted) setWorking(false);
    }
  }
  return <section aria-label="批量授权">
    <p>一名员工可选择多个品牌。多名员工请选同一品牌。</p>
    <fieldset className="admin-form" disabled={locked} onChange={()=>{setChecks([]);setNotice('');}}>
      <legend>批量授权</legend>
      {choices('员工',employees,'employee_id',people,setPeople,companies.length>1)}
      {choices('品牌',brands,'brand_id',companies,setCompanies,people.length>1)}
      {choices('应用',apps,'application_id',tools,ids=>{setTools(ids);setAction('');})}
      <label>操作<select value={action} onChange={e=>setAction(e.target.value)}><option value="">选择共同操作</option>
        {actions.map(x=><option key={x} value={x}>{labels[x]??x}</option>)}</select></label>
      {tools.length>0&&!actions.length&&<p>所选应用没有共同操作，请分开授权。</p>}
      <label>生效时间<input type="datetime-local" value={start} onChange={e=>setStart(e.target.value)}/></label>
      <label>到期时间（留空为无到期时间）<input type="datetime-local" value={end} onChange={e=>setEnd(e.target.value)}/></label>
      {badRange&&<p>到期时间需晚于现在和生效时间。</p>}
      <label>授权原因<textarea maxLength={500} value={reason} onChange={e=>setReason(e.target.value)}/></label>
      <button type="button" disabled={!ready} onClick={()=>void run(false)}>核对授权范围</button>
    </fieldset>
    {notice&&<p role="status">{notice}</p>}
    {checks.length>0&&<><div className="admin-table-scroll"><table><thead><tr><th>员工</th><th>品牌</th><th>应用</th><th>操作</th><th>核对结果</th></tr></thead>
      <tbody>{checks.slice().sort((a,b)=>Number(b.status==='eligible')-Number(a.status==='eligible')).map(c=><tr key={JSON.stringify([c.employeeId,c.brandId,c.appId])}>
        <td>{name(employees,'employee_id',c.employeeId)}</td><td>{name(brands,'brand_id',c.brandId)}</td><td>{name(apps,'application_id',c.appId)}</td>
        <td>{labels[c.action]??c.action}</td><td>{c.reason}</td></tr>)}</tbody></table></div>
      {operationReceiptsEnabled() && eligible.length>0 && <p>每次只提交第一项符合条件的授权。请在“我的操作”确认后，再选择剩余项目。</p>}
      <button type="button" disabled={locked||!ready||!eligible.length} onClick={()=>void run(true)}>{operationReceiptsEnabled() && eligible.length ? '确认首项授权' : `确认授权（${eligible.length} 项）`}</button></>}
  </section>;
}
