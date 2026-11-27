import {DEFAULT_RULES,REFERENCE_SAMPLE} from './reference-defaults.js';
export {REFERENCE_SAMPLE};
export function referenceRules(overrides={}){return structuredClone({...DEFAULT_RULES,...overrides});}
export function evidenceText(record,field,expected){
  const item=REFERENCE_SAMPLE.fields[field];if(!item)return '';
  const type=record?.fields?.['优惠券类型'],counts=item.scope==='通用'?item:item.byType[item.scope];
  if(!counts?.total)return '';
  const prefix=expected===counts.majority?'样本参考':'样本多数与当前参考不同';
  let text=`${prefix}：是 ${counts.yes}，否 ${counts.no}；多数占 ${(counts.share*100).toFixed(1)}%（${counts.total} 个有效值）`;
  if(item.scope==='通用'&&type){
    const specific=item.byType[type];
    if(specific?.total&&specific.yes&&specific.no)text+=`；${type}样本：是 ${specific.yes}，否 ${specific.no}`;
    if(!specific?.total)text+='；当前券型没有该项样本，需人工核对';
  }
  return text;
}
