import React, {useEffect, useState} from 'react';
import {ApiError, coreRequest} from '../api/core';
import {validExecutionName} from '../api/executionNames';
import {dispatchLabel, isDispatchModule, type DispatchRow} from '../api/platformTasks';
import {brandName, type Application, type Brand} from './catalog';

interface TaskDetail extends DispatchRow {
  module_id: string;
  source_state: 'AVAILABLE' | 'NOT_CONNECTED' | 'UNAVAILABLE';
  business_state: 'COMPLETED' | 'FAILED' | 'UNKNOWN';
  evidence_ref: string | null;
  error_code: string | null;
  receipt: {operation_id: string; state: string} | null;
}
const outcomes = {COMPLETED:'已完成', FAILED:'失败', UNKNOWN:'待核实'};
const receiptStates: Record<string,string> = {
  COMMITTED:'已生效', NOT_APPLIED:'未生效', PENDING:'待确认', UNKNOWN:'待核实',
};
const errors: Record<string,string> = {
  LEASE_EXPIRED:'任务领取已过期', RESOURCE_REVOKED:'资源授权已撤销',
  EXECUTION_EXPIRED:'执行已过期', HEARTBEAT_EXPIRED:'客户端连接已超时',
};

export default function EmployeeTaskDetail({row, brands, apps}: {
  row: DispatchRow; brands: Brand[]; apps: Application[];
}) {
  const [detail,setDetail] = useState<TaskDetail>();
  const [failure,setFailure] = useState('');
  const brand = brands.find(item=>item.brand_id===row.brand_id);
  const app = apps.find(item=>item.application_id===row.application_id);
  const module = app?.module_id;
  useEffect(()=>{
    const request = new AbortController();
    setDetail(undefined);
    setFailure('');
    coreRequest<TaskDetail>('/me/platform-tasks/'+encodeURIComponent(row.execution_id),{signal:request.signal})
      .then(result=>{
        if(request.signal.aborted)return;
        if(result.execution_id!==row.execution_id || (result.task_id || '')!==(row.task_id || '') ||
          result.display_name!==undefined && !validExecutionName(result.display_name) ||
          result.application_id!==row.application_id || result.brand_id!==row.brand_id ||
          !isDispatchModule(result.module_id) || (module && module!==result.module_id) ||
          !Object.hasOwn(outcomes,result.business_state) ||
          !['AVAILABLE','NOT_CONNECTED','UNAVAILABLE'].includes(result.source_state) ||
          (result.business_state!=='UNKNOWN' && (result.source_state!=='AVAILABLE' || !result.evidence_ref))) {
          throw Error('Invalid task detail');
        }
        setDetail(result);
      }).catch(error=>{
        if(request.signal.aborted)return;
        setFailure(error instanceof ApiError && [401,403,404].includes(error.status)
          ? '当前账号无法查看此任务。' : '任务详情暂时无法读取。');
      });
    return ()=>request.abort();
  },[row,module]);
  if(failure)return <p role="alert">{failure}</p>;
  if(!detail)return <p role="status">正在读取任务详情…</p>;
  return <dl className="dw-dispatch-detail">
    {detail.display_name && <><dt>任务名称</dt><dd>{detail.display_name}</dd></>}
    <dt>任务编号</dt><dd>{detail.task_id || '未记录'}</dd>
    <dt>执行编号</dt><dd>{detail.execution_id}</dd>
    <dt>状态</dt><dd>{dispatchLabel(detail.state)}</dd>
    <dt>品牌</dt><dd>{brand ? brandName(brand) : detail.brand_id}</dd>
    <dt>应用</dt><dd>{app?.name || detail.application_id}</dd>
    <dt>业务结果</dt><dd>{outcomes[detail.business_state]}</dd>
    {detail.source_state==='UNAVAILABLE' && <><dt>结果来源</dt><dd>暂时无法读取</dd></>}
    {detail.source_state==='NOT_CONNECTED' && <><dt>结果来源</dt><dd>暂无关联记录</dd></>}
    {detail.evidence_ref && <><dt>结果凭据</dt><dd>{detail.evidence_ref}</dd></>}
    {detail.error_code && errors[detail.error_code] && <><dt>异常原因</dt><dd>{errors[detail.error_code]}</dd></>}
    {detail.receipt && <><dt>回执编号</dt><dd>{detail.receipt.operation_id}</dd>
      <dt>回执状态</dt><dd>{receiptStates[detail.receipt.state] || '待核实'}</dd></>}
  </dl>;
}
