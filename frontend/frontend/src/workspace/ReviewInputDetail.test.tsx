import React from 'react';
import {cleanup,render,screen} from '@testing-library/react';
import {afterEach,describe,expect,it} from 'vitest';
import type {ReviewCollection} from '../api/reviewCollections';
import ReviewInputDetail from './ReviewInputDetail';

afterEach(cleanup);
it.each(['NOT_CONNECTED','AVAILABLE','UNAVAILABLE'])('插件任务不展示员工机登记 %s',source_state=>{
  render(<ReviewInputDetail task={{execution_device:'browser',execution_source:{source_state}} as ReviewCollection}/>);
  expect(screen.getByText('浏览器插件')).toBeTruthy();
  expect(screen.queryByText(/员工机|设备登记/)).toBeNull();
});
describe('原任务抽屉中的复查追溯',()=>{
  it('原参数显示在折叠区，不将Core协议说成客户端安装版',()=>{
    const task={review_input:{source_state:'AVAILABLE',schema_version:1,rule_version:'af-hco-review-rules-v1',standard_sha256:'a'.repeat(64),parameters:{activity_id:'P123',sheets:['活动'],baseline_sheet:null,filters:[{sheet_name:'活动',price_flags:['RL'],columns:[{column_index:0,values:['s:0001','n:0','null:','s:']}]}],product_source:'DATA_QUERY'}},
      execution_source:{source_state:'AVAILABLE',resource_id:'device-1',resource_kind:'EMPLOYEE_AGENT',worker_protocol_version:'1.1.0',version_source:'CURRENT_CORE_RESOURCE'}} as ReviewCollection;
    const {rerender}=render(<ReviewInputDetail task={task}/>);
    expect(screen.getByText('采集来源').nextElementSibling?.textContent).toBe('业务系统查询');
    expect(screen.queryByText('SIT合成联调')).toBeNull();
    rerender(<ReviewInputDetail task={{...task,collection_source_mode:'SIT_SYNTHETIC_ACCEPTANCE'}}/>);
    expect(screen.getByText('核准采集来源').nextElementSibling?.textContent).toBe('SIT合成联调');
    expect(screen.getByText('设置的读取方式').nextElementSibling?.textContent).toBe('业务系统查询');
    expect(screen.getByText('原始复查设置').closest('details')?.open).toBe(false);
    expect(screen.getByText('第 1 列：0001、0、空单元格、空文本')).toBeTruthy();
    expect(screen.getByText('不使用累计基准')).toBeTruthy();expect(screen.getByText('执行协议版本')).toBeTruthy();
    expect(screen.queryByText('客户端版本')).toBeNull();
  });
  it('未接入和预算不足保持未知，不显示假的原表或设备',()=>{
    render(<ReviewInputDetail task={{review_input:{source_state:'UNAVAILABLE'},execution_source:{source_state:'NOT_CONNECTED'}} as ReviewCollection}/>);
    expect(screen.getByText('原始设置暂无法完整显示，请查看已归档原表与输入文件。')).toBeTruthy();
    expect(screen.queryByText('原表摘要')).toBeNull();expect(screen.queryByText('当前员工机登记')).toBeNull();
  });
});
