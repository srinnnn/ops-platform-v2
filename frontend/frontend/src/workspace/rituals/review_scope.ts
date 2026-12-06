import type {ReviewRow} from './protocol';

export type ReviewDecision = {kind:'include';row:ReviewRow}|{kind:'exclude';reason:string};

export function prepareReview(
  candidateCodes:string[], decisions:Record<string,ReviewDecision>,
  batchId:string, testCode:string|null
):{rows:ReviewRow[];excluded_codes:Record<string,string>} {
  const unique=[...new Set(candidateCodes)];
  if(unique.length!==candidateCodes.length)throw new Error('候选款号列表存在重复');
  const rows:ReviewRow[]=[],excluded_codes:Record<string,string>={};
  if(testCode!==null){
    if(!batchId.startsWith('TEST-'))throw new Error('单品技术样例批次编号必须以 TEST- 开头');
    if(!/^\d{6,12}$/.test(testCode)||!unique.includes(testCode))throw new Error('技术样例目标款号必须在选中页候选中');
    const target=decisions[testCode];
    if(target?.kind!=='include'||target.row.code!==testCode)throw new Error('请先对照原页确认技术样例目标款号及价格');
    if(unique.some(code=>code!==testCode&&decisions[code]?.kind==='include'))
      throw new Error('已纳入其他款号；单品样例不能静默排除已确认商品');
    rows.push(target.row);
    for(const code of unique){
      if(code===testCode)continue;
      excluded_codes[code]=decisions[code]?.kind==='exclude'
        ?decisions[code].reason
        :`TEST_SCOPE_EXCLUDED: 本次技术样例仅核 ${testCode}；${code} 未作价格结论`;
    }
  }else{
    if(unique.some(code=>!decisions[code]))throw new Error('必须逐个纳入或排除所有候选款号');
    for(const code of unique){
      const decision=decisions[code];
      if(decision.kind==='include')rows.push(decision.row);
      else excluded_codes[code]=decision.reason;
    }
  }
  if(!rows.length)throw new Error('本期没有已确认的价格行');
  return {rows,excluded_codes};
}
