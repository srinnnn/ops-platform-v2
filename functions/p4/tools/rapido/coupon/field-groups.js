import {pageFields} from './fields.js';
import {FIXED_RULES} from './review.js';
export function couponFieldGroups(record){
  const fields=record.fields||{},values=pageFields(record),fixed=FIXED_RULES[fields['优惠券类型']]||{},standard=[],pending=[];
  for(const label of ['现金券编码','优惠券类型','发放类型']){
    if(label==='现金券编码'||label in fields)standard.push({label,value:label==='现金券编码'?record.number:fields[label],identity:true});
  }
  for(const [label,expected]of Object.entries(fixed)){const value=fields[label]??'';standard.push({label,value,expected,status:value===''?'unknown':value===expected?'match':'different'});}
  for(const [label,value]of Object.entries(values)){
    if(standard.some(item=>item.label===label))continue;
    pending.push({label,value});
  }
  if(fields['自叠加次数（次）']!==undefined&&!pending.some(item=>item.label==='自叠加次数（次）'))pending.push({label:'自叠加次数（次）',value:fields['自叠加次数（次）']});
  if(record.publicationStatus&&!pending.some(item=>item.label==='发布状态'))pending.unshift({label:'发布状态',value:record.publicationStatus});
  return {standard,pending};
}
