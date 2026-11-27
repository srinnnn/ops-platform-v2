export const commissionFields = [
  {source:'一次分成比例', target:'一次提成比例', fallback:0.05},
  {source:'二次直接分成比例', target:'二次直接提成比例', fallback:0},
  {source:'二次间接分成比例', target:'二次间接提成比例', fallback:0},
  {source:'二级自购二次直接分成比例', target:'新规则直接提成比例', fallback:0},
  {source:'二级自购二次间接分成比例', target:'新规则间接提成比例', fallback:0},
];
export const followFields = [
  {source:'积分抵扣', target:'积分抵扣'},
  {source:'允许使用储值', target:'使用储值'},
  {source:'允许使用优惠券', target:'使用优惠券'},
  {source:'允许使用红包', target:'使用红包'},
];
export const blank = v => v == null || String(v).trim() === '';
export const norm = v => String(v ?? '').trim();
export const headerKey = v => norm(v).replace(/[（(].*$/,'').replace(/\s/g,'');
export const number = v => {
  if (blank(v)) return null;
  const t=norm(v), p=t.endsWith('%'), n=Number(p?t.slice(0,-1):t);
  return Number.isFinite(n)?n/(p?100:1):null;
};
export function prepare(sheets, kind) {
  const keyNames = kind==='backend'?['款号','商品货号','货号']:['商品货号','货号','款号'];
  const recognized = kind==='commission'?commissionFields.map(f=>f.source):kind==='follow'?followFields.map(f=>f.source):['SKU','积分抵扣','一次提成比例'];
  const tables=[];
  for(const sheet of sheets) {
    let at=-1;
    for(let i=0;i<Math.min(sheet.rows.length,40);i++) {
      const headers=(sheet.rows[i]||[]).map(headerKey);
      if(headers.some(h=>keyNames.includes(h)) && headers.some(h=>recognized.includes(h))) {at=i;break;}
    }
    if(at<0)continue;
    const headers=Array.from(sheet.rows[at],norm), normalized=headers.map(headerKey);
    const duplicates=normalized.filter((h,i)=>h&&normalized.indexOf(h)!==i);
    if(duplicates.length)throw Error(`${sheet.name} 表头重复：${[...new Set(duplicates)].join('、')}`);
    const keyIndex=keyNames.map(k=>normalized.indexOf(k)).find(i=>i>=0);
    const rows=sheet.rows.slice(at+1).map((values,i)=>({sheet:sheet.name,row:at+i+2,key:norm(values[keyIndex]),values:Object.fromEntries(headers.map((h,j)=>[headerKey(h),values[j]??null]))})).filter(r=>Object.values(r.values).some(v=>!blank(v)));
    tables.push({sheet:sheet.name,headers:normalized,rows});
  }
  if(!tables.length)throw Error(`未识别到${{backend:'后台导出',commission:'分销比例',follow:'跟随规则'}[kind]}表头。需包含货号列及相应复核字段（检查前 40 行）。`);
  return {tables,rows:tables.flatMap(t=>t.rows)};
}
export function review({commission,follow,backend,mapping}) {
  if(!commission&&!follow)throw Error('请至少选择一份品牌方实际填写的表。');
  const results=[], notices=[], index=new Map();
  for(const row of backend.rows) {if(!row.key){notices.push(`后台 ${row.sheet} 第 ${row.row} 行没有款号，无法匹配。`);continue;}const list=index.get(row.key)||[];list.push(row);index.set(row.key,list);}
  const sourceKeys=new Set(), checkedRows=new Set();let id=0;
  const add=(data)=>results.push({id:++id,...data});
  for(const [kind,source,fields] of [['分销比例',commission,commissionFields],['跟随规则',follow,followFields]]) {
    if(!source)continue;
    const sourceIndex=new Map();
    for(const row of source.rows){if(!row.key){add({kind,key:'（空货号）',field:'货号',status:'待确认',source:row,reason:'品牌表有内容但未填写货号，无法核对。'});continue;}sourceKeys.add(row.key);const group=sourceIndex.get(row.key)||[];group.push(row);sourceIndex.set(row.key,group);}
    for(const [key,brandRows] of sourceIndex) {
      const matched=index.get(key)||[];
      if(!matched.length){add({kind,key,field:'货号',status:'缺失',source:brandRows[0],reason:'后台导出表未找到该货号；请确认导出范围及品牌表是否为本批实际数据。'});continue;}
      for(const row of matched)checkedRows.add(`${row.sheet}:${row.row}`);
      for(const f of fields) {
        const applicable=brandRows.filter(r=>Object.hasOwn(r.values,headerKey(f.source)));
        if(!applicable.length){add({kind,key,field:f.target,status:'待确认',source:brandRows[0],reason:`品牌表缺少「${f.source}」列，不能判断。`});continue;}
        const inputs=applicable.map(r=>r.values[headerKey(f.source)]);
        if(kind==='跟随规则'&&inputs.every(blank))continue;
        const evidence=kind==='跟随规则'?applicable.find(r=>!blank(r.values[headerKey(f.source)])):applicable[0];
        const expectedValues=inputs.filter(v=>kind==='分销比例'||!blank(v)).map(v=>kind==='分销比例'?(blank(v)?f.fallback:number(v)):(Object.hasOwn(mapping,norm(v))?mapping[norm(v)]:undefined));
        if(expectedValues.some(v=>v==null)){add({kind,key,field:f.target,status:'待确认',source:applicable[0],brandValue:inputs.map(v=>blank(v)?'（空白）':v).join(' / '),reason:kind==='分销比例'?'品牌比例不是有效数值。':'品牌值没有已确认的含义映射，请先在规则设置中确认。'});continue;}
        if(new Set(expectedValues).size>1){add({kind,key,field:f.target,status:'冲突',source:applicable[0],brandValue:inputs.map(v=>blank(v)?'（空白）':v).join(' / '),reason:`同一货号有多个不同的品牌值，来源行：${applicable.map(r=>`${r.sheet}!${r.row}`).join('、')}。`});continue;}
        const expected=expectedValues[0],fromDefault=kind==='分销比例'&&inputs.every(blank);
        for(const row of matched) {
          const present=Object.hasOwn(row.values,headerKey(f.target)), actual=row.values[headerKey(f.target)];
          const pass=present&&(kind==='分销比例'?(number(actual)!==null&&Math.abs(number(actual)-expected)<1e-10):norm(actual)===expected);
          const brandValue=evidence.values[headerKey(f.source)];
          add({kind,key,sku:norm(row.values.SKU),field:f.target,brandValue:blank(brandValue)?'（空白）':brandValue,expected,actual:actual??'',status:present?(pass?'一致':'不一致'):'待确认',source:evidence,backend:row,reason:!present?`后台缺少「${f.target}」列。`:kind==='分销比例'?(fromDefault?`品牌为空白，按默认值 ${expected.toFixed(3)} 核对。`:'按品牌填写的比例数值核对；百分号和小数按同一比例计算。'):`品牌值 ${brandValue} 对应「${expected}」。`});
        }
      }
      if(kind==='跟随规则')for(const row of brandRows) {
        const ignored=new Set(['商品货号','货号','款号','SKU',...followFields.map(f=>f.source)]);
        for(const [h,v] of Object.entries(row.values))if(!blank(v)&&!ignored.has(h))add({kind,key,field:h,status:'待确认',source:row,brandValue:v,reason:'该字段尚未配置复核规则，未自动判定通过。'});
        if(!blank(row.values.SKU))add({kind,key,field:'SKU',status:'待确认',source:row,brandValue:row.values.SKU,reason:'当前按货号核对全部 SKU；此品牌行填写了 SKU，需确认是否改为 SKU 范围。'});
      }
    }
  }
  const counts=Object.fromEntries(['一致','不一致','缺失','冲突','待确认'].map(s=>[s,results.filter(r=>r.status===s).length]));
  return {results,counts,notices,sourceCount:sourceKeys.size,matchedCount:[...sourceKeys].filter(k=>index.has(k)).length,skuCount:checkedRows.size,backendRows:backend.rows.length,outsideCount:[...index.keys()].filter(k=>!sourceKeys.has(k)).length};
}
