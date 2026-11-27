type Data=Record<string,any>;
const same=(a:any,b:any)=>JSON.stringify(a)===JSON.stringify(b);

// Supplements fill missing standards; they never choose a different business target silently.
export function mergeStandard(target:Data,row:Data,kind:string){
  if(kind==='gift'){
    if(!row.sku_id)throw Error('赠品标准必须提供完整 SKU ID');
    const key=row.expected_gifts!=null?'expected_gifts':row.expected_gift_names!=null?'expected_gift_names':null;
    if(!key)throw Error('补充赠品无法识别，请核对原表读取说明');
    const other=key==='expected_gifts'?'expected_gift_names':'expected_gifts';
    if(target[other]!=null||target[key]!=null&&!same(target[key],row[key]))throw Error('补充赠品与主表已有标准冲突，请确认使用哪份标准后重新生成清单');
    target[key]=structuredClone(row[key]);
    return;
  }
  if(Object.keys(row.source?.field_issues||{}).some(k=>['coupon_discount','coupon_id','threshold'].includes(k)))throw Error('补充券字段读取失败，不能作为有效标准');
  const options=row.expected_coupons||[];
  if(!options.length)throw Error('补充表未提供可识别券金额');
  const primary=target.expected_coupons||[];
  if(primary.length){
    if(primary.length!==1||options.length!==1)throw Error('多条补充券标准需明确对应，不能自动取最大值');
    const merged={...primary[0]};
    for(const [key,value] of Object.entries(options[0])){
      if(value==null)continue;
      if(merged[key]!=null&&(key==='amount'||key==='threshold'?Number(merged[key])!==Number(value):merged[key]!==value))throw Error('补充券与主表已有标准冲突，不能自动覆盖');
      merged[key]=value;
    }
    target.expected_coupons=[merged];
  }else{
    if(options.length!==1)throw Error('补充券标准存在多条候选，请明确对应后重新导入');
    target.expected_coupons=structuredClone(options);
  }
}
