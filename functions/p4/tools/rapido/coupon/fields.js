// Generated from the verified local tool. Run build-extension.mjs to update.
export function pageFields(record) {
  if(!record.pageSchema?.length)throw Error('此记录缺少页面字段结构，请先重新校验已读券');
  const fields=record.fields,out={'现金券编码':record.number||''};
  const nonempty=value=>value!==''&&value!=null;
  for(const {label} of record.pageSchema){
    if(label==='是否显示优惠券名称')continue;
    let value=fields[label]??'',columnName=label;
    if(label==='是否开启自叠加'){
      const count=fields['自叠加次数（次）'];
      if(nonempty(count))value=[value,`自叠加次数：${count} 次`].filter(nonempty).join('\n');
    }else if(label==='订单满'){
      const min=fields['订单满金额（元）'],max=fields['订单满金额上限（元）'],deduct=fields['抵扣金额（元）'],discount=fields['折扣系数'];
      const lines=[];
      if(nonempty(min))lines.push(nonempty(max)?`满（${min}）-（${max}）元`:`满 ${min} 元`);
      if(nonempty(deduct))lines.push(`抵扣 ${deduct} 元`);
      if(nonempty(discount))lines.push(`折扣系数：${discount}`);
      if(nonempty(fields['前端隐藏优惠券面额区域']))lines.push(`前端隐藏优惠券面额区域：${fields['前端隐藏优惠券面额区域']}`);
      value=lines.join('\n');
    }else if(label==='有效期'){
      const duration=Object.keys(fields).find(k=>/^有效期（.+）$/.test(k));
      if(duration){columnName=duration;value=fields[duration]??'';}
      else value=[['开始时间',fields['有效期—开始时间']],['结束时间',fields['有效期—结束时间']]].filter(([,v])=>nonempty(v)).map(([k,v])=>`${k}：${v}`).join('\n')||value;
    }else if(label==='领券冻结时间'){
      columnName='领券冻结时间（小时）';value=fields[columnName]??'';
    }else if(label==='领券次数限制'){
      const mode=fields['领券次数限制方式'],count=fields['领券次数限制数量（次）'];
      value=[mode,nonempty(count)?`${count} 次`:''].filter(nonempty).join(' ');
    }else if(label==='注册时间领券限制'){
      value=[['开始',fields['注册时间领券限制—开始']],['结束',fields['注册时间领券限制—结束']]].filter(([,v])=>nonempty(v)).map(([k,v])=>`${k}：${v}`).join('\n');
    }
    if(typeof value==='string'&&/^[-—]+无[-—]+$/.test(value.trim()))value='';
    if(label==='订单满')columnName='订单满()-()';
    out[columnName]=value;
  }
  return out;
}
export function groupRecords(records) {
  const headers=[];
  for (const record of records) {
    const keys=Object.keys(pageFields(record));
    for(let i=0;i<keys.length;i++){
      if(headers.includes(keys[i]))continue;
      // Place fields new to a coupon type near their next shared page label.
      const next=keys.slice(i+1).find(key=>headers.includes(key));
      headers.splice(next==null?headers.length:headers.indexOf(next),0,keys[i]);
    }
  }
  return records.length?[{headers,records}]:[];
}
