import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {it,expect} from 'vitest';
import {SourceMappingEditor,sourceDraft,mappingBody,mappingProblems,columnValid} from '../frontend/src/source-mapping';
import {LiveProgress,ConnectionCard} from '../frontend/src/business-ui';

const file={artifact_id:'new-file',sheets:[{name:'下一期新表',max_content_row:160,candidates:{},hidden:false,suggested_period:null}],smart_import:{options:[],recommended_id:null}};
it('an unrecognized sheet still has editable columns and visible sample placeholders',()=>{
 const output=renderToStaticMarkup(React.createElement(SourceMappingEditor,{file,api:async()=>({}),onInvalidate:()=>{},onValidated:()=>{}}));
 expect(output).toContain('下一期新表');expect(output).toContain('商品ID列');expect(output).toContain('赠品列');expect(output).toContain('前三行内容');expect(output).toContain('未识别，请填写');
 expect(output).not.toContain('高级');expect(output).not.toContain('<details');
});
it('unknown headers do not fill in missing discounts or gifts as zero',()=>{
 const draft=sourceDraft(file,'下一期新表')!;
 expect(mappingProblems(draft).some(s=>s.includes('官方立减'))).toBe(true);
 draft.columns={item_id:'B',sku_id:'F',activity_price:'Z',target_price:'AA',gift:'AF'};draft.absent_fields=['official_discount','item_discount','coupon_discount'];
 expect(mappingProblems(draft)).toEqual([]);
 const mapped=mappingBody(file,draft,[4,5]);expect(mapped.absent_fields).toHaveLength(3);expect(mapped.columns).not.toHaveProperty('coupon_discount');expect(mapped.row_numbers).toEqual([4,5]);expect(mapped.wizard_checked).toBe(true);
});
it('every worksheet can be selected including one with no recognized product block',()=>{
 const mixed={...file,sheets:[...file.sheets,{name:'未知表头',hidden:false,max_content_row:8},{name:'隐藏内容',hidden:true,max_content_row:4}]};
 const output=renderToStaticMarkup(React.createElement(SourceMappingEditor,{file:mixed,api:async()=>({}),onInvalidate:()=>{},onValidated:()=>{}}));
 expect(output).toContain('未知表头');expect(output).toContain('隐藏内容');
 expect(sourceDraft(mixed,'未知表头')?.sheet).toBe('未知表头');
});
it('column letters include later Excel columns but reject malformed or out-of-range letters',()=>{
 expect(columnValid('AA')).toBe(true);expect(columnValid('XFD')).toBe(true);expect(columnValid('XFE')).toBe(false);expect(columnValid('A1')).toBe(false);
});
it('progress does not expose the removed technical details and connection code has a copy action',()=>{
 const output=renderToStaticMarkup(React.createElement(LiveProgress,{status:{id:'hidden-run-id',status:'RUNNING',started_at:new Date().toISOString(),connection:'CONNECTED',auto_collection:'RUNNING',progress:{total:4,received:0,modules:[],percent:0}}}));
 expect(output).not.toContain('技术详情');expect(output).not.toContain('hidden-run-id');expect(output).not.toContain('CONNECTED');
 const connection=renderToStaticMarkup(React.createElement(ConnectionCard,{dashboard:null,code:'12345678',onPair:()=>{},onRevoke:()=>{},busy:false}));expect(connection).toContain('复制连接码');
});
