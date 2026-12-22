import {expect,it} from 'vitest';
import {isAnfReviewPreset,type AnfReviewPreset} from './workflowTemplate';
const preset=():AnfReviewPreset=>({kind:'af-hco-review',schema_version:1,parameters:{activity_id:'P123',sheets:['当前'],filters:[{sheet_name:'当前',price_flags:['RL'],columns:[{column_index:3,values:['s:A']}]}],product_source:'DATA_QUERY'},column_headers:[{sheet_name:'当前',column_index:3,label:'分组'}]});
it('只接受规则参数及精确表头映射，不允许混入凭据文件与授权',()=>{
  expect(isAnfReviewPreset(preset())).toBe(true);
  for(const extra of [{token:'secret'},{file_id:'old-file'},{employee_id:'other'},{schedule:'tomorrow'}])expect(isAnfReviewPreset({...preset(),...extra})).toBe(false);
});
it('列名缺失、重复、错表或超预算均拒绝，不静默丢弃参数',()=>{
  const row=preset();
  expect(isAnfReviewPreset({...row,column_headers:[]})).toBe(false);
  expect(isAnfReviewPreset({...row,column_headers:[...row.column_headers,...row.column_headers]})).toBe(false);
  expect(isAnfReviewPreset({...row,column_headers:[{...row.column_headers[0],sheet_name:'另一表'}]})).toBe(false);
  row.parameters.filters[0].columns[0].values=Array.from({length:12000},(_,index)=>'s:分组'+index);expect(isAnfReviewPreset(row)).toBe(false);
});
