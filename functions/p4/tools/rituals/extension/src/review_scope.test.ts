import {describe,expect,it} from 'vitest';
import {prepareReview, type ReviewDecision} from './review_scope';
import type {ReviewRow} from './protocol';

const row=(code:string):ReviewRow=>({code,name:'已确认名称',specification:'2026',price_minor:29000,
  currency:'CNY',price_field:'base_sale_price',channels:['mini_program'],
  source_regions:[{document_sha256:'a'.repeat(64),page:14,bbox:[0,0,1,1],text:'原页行',method:'text'}],
  confirmation_note:'本人对照原文逐项确认'});
const include=(code:string):ReviewDecision=>({kind:'include',row:row(code)});

describe('技术单品范围不会被静默扩大或当作全批次',()=>{
  it('只有目标已确认且为 TEST 批次才可批量标注同页其他款号为范围外',()=>{
    const decisions={'1122506':include('1122506')};
    expect(()=>prepareReview(['1122506','1122511'],decisions,'正式批次','1122506')).toThrow('TEST-');
    const result=prepareReview(['1122506','1122511'],decisions,'TEST-1122506','1122506');
    expect(result.rows.map(x=>x.code)).toEqual(['1122506']);
    expect(result.excluded_codes['1122511']).toContain('未作价格结论');
  });
  it('目标没有亲自确认或其他款号已纳入时阻止提交',()=>{
    expect(()=>prepareReview(['1122506'],{},'TEST-1122506','1122506')).toThrow('目标款号');
    expect(()=>prepareReview(['1122506','1122511'],{'1122506':include('1122506'),'1122511':include('1122511')},
      'TEST-1122506','1122506')).toThrow('已纳入其他款号');
  });
  it('正式批次仍要求处理每一个候选',()=>{
    expect(()=>prepareReview(['1122506','1122511'],{'1122506':include('1122506')},'正式批次',null)).toThrow('逐个');
  });
});
