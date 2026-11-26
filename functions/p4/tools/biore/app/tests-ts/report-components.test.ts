import {it,expect} from 'vitest';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {GiftSummary,GiftReasonDetails,FindingsTable,resultStatus,resultReason} from '../frontend/src/report-components';
const base={entry_id:'row',item_id:'100000000000',sku_id:'200000000000',module:'gift'};
function html(result:any,observations:any[]=[]){return renderToStaticMarkup(React.createElement(GiftSummary,{run:{report:{results:[result]},observations},plan:null}));}
it('gift evidence missing remains unknown instead of claiming no gifts',()=>{
 const output=html({...base,status:'UNKNOWN',reason:'未收到赠品证据',expected:[{name:'洁颜油30ml',quantity:null}]});
 expect(output).toContain('未取得可靠赠品配置');expect(output).not.toContain('>无赠品<');expect(output).toContain('数量未注明');
});
it('gift display pairs actual items with the order of expected comparisons',()=>{
 const oil={gift_id:'10001',gift_sku_id:'0',title:'后台-洁颜油30ml',quantity:2},sun={gift_id:'10002',gift_sku_id:'0',title:'后台-防晒液10ml',quantity:1};
 const output=html({...base,status:'PASS',expected:[{name:'洁颜油30ml',quantity:2},{name:'防晒液10ml',quantity:null}],actual:[sun,oil],comparisons:[{actual:oil},{actual:sun}]});
 expect(output.indexOf('后台-洁颜油')).toBeLessThan(output.indexOf('后台-防晒液'));expect(output).toContain('× 2');expect(output).toContain('数量未注明');
});
it('missing gift match and extra actual item are both visible',()=>{
 const output=html({...base,status:'FAIL',expected:[{name:'洁颜油30ml',quantity:1}],actual:[{gift_id:'10003',title:'后台多配赠品',quantity:1}],comparisons:[{actual:null}]});
 expect(output).toContain('未匹配到标准赠品');expect(output).toContain('后台多配赠品');expect(output).toContain('异常');
});
it('no formula skip and unsupported formula gap remain distinct',()=>{
 expect(resultStatus({module:'formula',status:'NOT_APPLICABLE'})).toBe('无公式，跳过');
 expect(resultReason({module:'formula',status:'NOT_APPLICABLE'})).toContain('优惠金额是否正确');
 expect(resultStatus({module:'formula',status:'UNKNOWN'})).toBe('无法判断');
 expect(resultReason({module:'formula',status:'UNKNOWN',reason:'外部公式未支持'})).toBe('外部公式未支持');
});
it('gift list shows the plain conclusion while full activity evidence stays in closed details',()=>{
 const r={...base,gift_scope:'fixed',status:'UNKNOWN',reason:'technical old reason PM260323117683',display_status:'只找到同名旧活动',display_reason:'表里要求送「斜挎包」，本期没找到对应配置；OMS只找到1个同名旧活动，已结束。',display_action:'核对本期是否仍赠送',display_details:[{label:'同名活动',value:'PM260323117683，2026-04-01 至 2026-04-07，赠送时间已结束'}]};
 const output=renderToStaticMarkup(React.createElement(FindingsTable,{findings:[{id:'f',result:r,actions:[]}],labels:{gift:'赠品核对'},onSave:async()=>{}}));
 expect(output).toContain('表里要求送');expect(output).toContain('只找到同名旧活动');expect(output).toContain('PM260323117683');
 expect(output.split('<details')[0]).not.toContain('PM260323117683');expect(output).not.toMatch(/<details[^>]*\bopen\b/);
 const details=renderToStaticMarkup(React.createElement(GiftReasonDetails,{result:r}));expect(details).toContain('建议：');expect(details).toContain('赠送时间已结束');
 expect(resultReason(r)).toBe(r.display_reason);expect(resultStatus(r)).toBe(r.display_status);
});
