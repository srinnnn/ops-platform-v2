import {useEffect,useState} from 'react';
import {ApiError} from '../api/core';
import {identityPath,isIdentity,readIdentity,type FeishuIdentity} from '../api/feishuIdentity';
import {MutationFeedback,useMutation} from './OperationGuard';

const description:Record<FeishuIdentity['status'],string>={
  BOUND:'已关联',
  NO_NUMBER:'缺少已核实的工号，请先核对人事系统中的工号。',
  REVOKED:'已撤销关联。确认工号无误后，可重新匹配。',
  NO_PERMISSION:'飞书应用缺少通讯录读取权限。请管理员核对权限和可读范围后重新匹配。',
  CONFLICT:'工号或关联信息有冲突。请先核对员工与飞书通讯录中的工号，再重新匹配。',
  UNBOUND:'尚未关联。请核对通讯录中的工号、在职状态和应用可读范围。',
  DISABLED:'飞书关联已停用，不再接收通知。请核对员工在职状态。',
  UNAVAILABLE:'暂时无法核对飞书通讯录，请稍后重新匹配。',
};

export default function EmployeeFeishuIdentity({employee,active}:{employee:string;active:boolean}) {
  const mutation=useMutation();
  const [identity,setIdentity]=useState<FeishuIdentity>();
  const [confirming,setConfirming]=useState(false);
  const [error,setError]=useState('');
  const [attempt,reload]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setError('');setIdentity(undefined);setConfirming(false);
    readIdentity(employee,controller.signal).then(value=>{
      if(!controller.signal.aborted)setIdentity(value);
    }).catch(reason=>{
      if(!controller.signal.aborted)setError(reason instanceof ApiError && [401,403].includes(reason.status)
        ? '当前账号无权查看飞书关联。':'暂时无法读取飞书关联。');
    });
    return ()=>controller.abort();
  },[employee,attempt]);
  const disabled=mutation.busy||mutation.unknown;
  const row=identity?.employee_id===employee?identity:undefined;
  function change(action:'recheck'|'revoke') {
    if(!row || disabled || (action==='revoke' ? !confirming || !row.binding_id : !active))return;
    setConfirming(false);setError('');
    void mutation.run('feishu-identity',identityPath(employee)+'/'+action,'POST',{
      expected_revision:row.revision,...(action==='revoke'?{binding_id:row.binding_id}:{}),
    },async receipt=>{
      try {
        if(!isIdentity(receipt,employee) || receipt.revision!==row.revision+1 ||
          action==='revoke' && (receipt.status!=='REVOKED' || receipt.binding_id===row.binding_id))throw Error();
        const current=await readIdentity(employee);
        if(current.revision<receipt.revision || current.revision===receipt.revision &&
          (current.status!==receipt.status || current.binding_id!==receipt.binding_id))throw Error();
        setIdentity(current);setError('');
      } catch {
        setIdentity(undefined);setError('关联结果待确认，请核对原操作，勿重复提交。');
        throw Error('READBACK_MISMATCH');
      }
    });
  }
  return <section aria-label="飞书关联">
    <h4>飞书关联</h4>
    {error?<p role="alert">{error}</p>:!row?<p role="status">正在读取飞书关联…</p>:<>
      <dl className="dw-dispatch-detail">
        <dt>工号</dt><dd>{row.employee_number||'待核实'}</dd>
        <dt>关联状态</dt><dd role="status">{row.status==='REVOKED' && row.binding_id
          ?'已撤销一条关联，仍有其他关联待核对。':description[row.status]}</dd>
        {row.binding_id && <><dt>关联编号</dt><dd>{row.binding_id}</dd></>}
      </dl>
      {confirming?<div>
        <p>仅撤销上方编号对应的关联。撤销后，当前飞书账号将无法接收这名员工的任务通知。</p>
        <button type="button" className="dw-button" disabled={disabled} onClick={()=>change('revoke')}>确认撤销关联</button>
        <button type="button" className="dw-button" onClick={()=>setConfirming(false)}>取消</button>
      </div>:<>
        {active && row.employee_number && <button type="button" className="dw-button" disabled={disabled}
          onClick={()=>change('recheck')}>{row.binding_id?'核对飞书关联':'按工号匹配飞书'}</button>}
        {row.binding_id && <button type="button" className="dw-button" disabled={disabled}
          onClick={()=>setConfirming(true)}>撤销飞书关联</button>}
      </>}
    </>}
    {(error || row && !confirming) && <button type="button" className="dw-button" disabled={mutation.busy}
      onClick={()=>reload(n=>n+1)}>重新读取关联</button>}
    {mutation.busy && <p role="status">正在核对操作结果…</p>}
    <MutationFeedback/>
  </section>;
}
