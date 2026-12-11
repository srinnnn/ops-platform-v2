import React from 'react';
import {afterEach,expect,it} from 'vitest';
import {cleanup,render,screen} from '@testing-library/react';
import type {ReviewAuditTrace} from '../api/reviewAuditTrace';
import ReviewTaskTrace from './ReviewTaskTrace';

afterEach(cleanup);
const trace=():ReviewAuditTrace=>({coverage:'CONFIRMED_ONLINE_LINKS_ONLY',
  operation_receipts:{source_state:'AVAILABLE',truncated:false,items:[{operation_id:'12345678-1234-1234-1234-123456789abc',operation_type:'execution.display-name.update',state:'UNKNOWN',acknowledgement_state:'UNACKNOWLEDGED'}]},
  audit_events:{source_state:'AVAILABLE',truncated:false,items:[{event_id:'audit-fixture',action:'execution.display-name.update',occurred_at:'2026-12-07T10:00:00Z',outcome:'success'}]}});

it('保留回执未知与确认状态，审计成功不当成复查通过',()=>{
  render(<ReviewTaskTrace trace={trace()}/>);
  expect(screen.getByText(/待核实 · 待确认/)).toBeTruthy();
  expect(screen.getByText(/记录成功/)).toBeTruthy();
  expect(screen.getAllByText(/修改任务名称/)).toHaveLength(2);
  expect(screen.queryByText(/execution.display-name.update/)).toBeNull();
  expect(screen.queryByText('通过')).toBeNull();
  expect(screen.getByText('以下仅列出能够确认关联的在线记录，不代表完整历史。')).toBeTruthy();
});
it('未连接与读取失败均不伪装成没有历史',()=>{
  const {rerender}=render(<ReviewTaskTrace/>);
  expect(screen.getByText('尚无可核实的关联回执，不能据此认定没有历史回执。')).toBeTruthy();
  const value=trace();value.operation_receipts={source_state:'UNAVAILABLE',items:[],truncated:false};
  value.audit_events={source_state:'UNAVAILABLE',items:[],truncated:false};
  rerender(<ReviewTaskTrace trace={value}/>);
  expect(screen.getByText('关联回执暂时无法核实。')).toBeTruthy();
  expect(screen.getByText('关联审计暂时无法核实。')).toBeTruthy();
});
