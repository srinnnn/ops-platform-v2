import {describe,expect,it} from 'vitest';
import {readReviewInput,readReviewExecutionSource} from './reviewTrace';

const sha='a'.repeat(64);
const input=()=>({source_state:'AVAILABLE',schema_version:1,rule_version:'af-hco-review-rules-v1',standard_sha256:sha,
  parameters:{activity_id:'P123',sheets:['活动'],baseline_sheet:null,filters:[{sheet_name:'活动',price_flags:['RL'],columns:[{column_index:0,values:['s:0001','n:0','null:']}]}],product_source:'DATA_QUERY'}});
describe('复查输入与当前设备追溯',()=>{
  it('保留原始参数类型、前导零、空基准和真实零，不持有原响应引用',()=>{
    const source=input(),out=readReviewInput(source,sha);expect(out).toEqual(source);
    source.parameters.sheets.push('后改');if(out.source_state!=='AVAILABLE')throw Error('missing');
    expect(out.parameters.sheets).toEqual(['活动']);expect(out.parameters.filters[0].columns[0].values).toEqual(['s:0001','n:0','null:']);
  });
  it.each([{rule_version:'other'},{standard_sha256:'b'.repeat(64)},{token:'secret'},
    {parameters:{...input().parameters,file_id:'private'}},
    {parameters:{...input().parameters,filters:[{sheet_name:'活动',price_flags:['RL'],columns:[{column_index:0,values:['0001']}]}]}},
    {parameters:{...input().parameters,filters:[{sheet_name:'活动',price_flags:['RL'],columns:[{column_index:0,values:Array.from({length:2000},(_,i)=>'s:'+String(i).padStart(8,'0'))}]}]}}])('拒绝损坏或越界输入，不展示部分参数：%j',change=>{
    expect(()=>readReviewInput({...input(),...change},sha)).toThrow();
  });
  it('没有来源与超出显示预算不伪造默认配置',()=>{
    expect(readReviewInput(undefined,undefined)).toEqual({source_state:'NOT_CONNECTED'});
    expect(readReviewInput({source_state:'UNAVAILABLE'},undefined)).toEqual({source_state:'UNAVAILABLE'});
    expect(()=>readReviewInput({source_state:'UNAVAILABLE',parameters:input().parameters},sha)).toThrow();
  });
  const device={source_state:'AVAILABLE',resource_id:'device-1',resource_kind:'EMPLOYEE_AGENT',worker_protocol_version:'1.1.0',version_source:'CURRENT_CORE_RESOURCE',observed_at:'2026-12-07T10:00:00Z'};
  const timestamp=(value:unknown)=>typeof value==='string'&&value==='2026-12-07T10:00:00Z';
  it('只显示绑定执行的当前Core登记，不捏造安装包版本',()=>{
    expect(readReviewExecutionSource(device,timestamp)).toEqual(device);
    expect(readReviewExecutionSource(undefined,timestamp)).toEqual({source_state:'NOT_CONNECTED'});
  });
  it.each([{resource_kind:'SERVER_WORKER'},{version_source:'INSTALLED_PACKAGE'},{gui_version:'0.3.0'},
    {observed_at:'invalid'},{worker_protocol_version:'secret'},{owner_subject:'private'}])('拒绝设备元数据扩张：%j',change=>{
    expect(()=>readReviewExecutionSource({...device,...change},timestamp)).toThrow();
  });
});
