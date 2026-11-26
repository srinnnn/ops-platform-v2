export const DEFAULT_RANGES = [
  {name:'人模',start:'20260603',end:'20261021'},
  {name:'大片',start:'20260624',end:'20261022'},
  {name:'上架PDP',start:'20260526',end:'20261015'},
];

export const PDP_ROOT = String.raw`\\bzdocs\Skechers新盘\设计部\Columbia工作记录\PDP`;
export function fullMaterialPath(relative) {
  return PDP_ROOT+'\\'+relative.replace(/\//g,'\\').replace(/^\\+/, '');
}

export function isSkuFolder(name) {
  return /^[A-Za-z]{2}[0-9]{4}(?:[0-9]{3})?(?:[-_ ].*)?$/.test(name);
}

const pathKey = path => path.replace(/\//g,'\\').toLowerCase();
export function mergeRecords(existing, incoming) {
  const records = [...existing], seen = new Set(existing.map(row=>pathKey(row.path)));
  for (const row of incoming) {
    if (!seen.has(pathKey(row.path))) { records.push(row); seen.add(pathKey(row.path)); }
  }
  return {records,added:records.length-existing.length};
}

export function validDate(value) {
  if (!/^\d{8}$/.test(value)) return false;
  const date = new Date(`${value.slice(0,4)}-${value.slice(4,6)}-${value.slice(6,8)}T00:00:00Z`);
  return !Number.isNaN(+date) && date.toISOString().slice(0,10).replaceAll('-','')===value;
}

// Only directory entries are read. Recognized SKU directories are never entered.
export async function scanMaterials(root, year, ranges, existing=[], {signal,onProgress=()=>{},mode='incremental'}={}) {
  if(!['incremental','full'].includes(mode))throw new Error('未知读取方式');
  if (!/^20\d{2}$/.test(String(year))) throw new Error('请填写四位年份（2000—2099）');
  for (const range of ranges) {
    if (!DEFAULT_RANGES.some(item=>item.name===range.name) || !validDate(range.start) || !validDate(range.end) ||
        !range.start.startsWith(String(year)) || !range.end.startsWith(String(year)) || range.start>range.end) {
      throw new Error(range.name+'的起止日期必须有效、属于所选年份，且开始日期不晚于结束日期');
    }
  }
  const seen = new Set(existing.map(row=>pathKey(row.path))), readKeys=new Set(), incoming=[],newRecords=[],counts={};
  let visited=0,matched=0;
  const check = () => { if (signal?.aborted) throw new DOMException('已停止扫描；本次未保存，原有索引保留','AbortError'); };
  for (const range of ranges) {
    check(); counts[range.name]=0;
    let yearHandle;
    try { yearHandle=await (await root.getDirectoryHandle(range.name)).getDirectoryHandle(String(year)); }
    catch (error) { throw new Error(`无法读取 ${range.name}\\${year}：${error.message}`); }
    for await (const batch of yearHandle.values()) {
      check();
      if (batch.kind!=='directory') continue;
      const date=batch.name.match(/^(20\d{6})/)?.[1];
      if (!date || !validDate(date) || date<range.start || date>range.end) continue;
      const stack=[{handle:batch,path:`${range.name}\\${year}\\${batch.name}`}];
      while (stack.length) {
        check();
        const current=stack.pop(); visited++;
        onProgress({path:current.path,visited,matched,added:newRecords.length});
        for await (const child of current.handle.values()) {
          check(); if (child.kind!=='directory') continue;
          const path=current.path+'\\'+child.name;
          if (isSkuFolder(child.name)) {
            matched++; counts[range.name]++;
            const key=pathKey(path);
            if (!readKeys.has(key)) {
              const row={sku:child.name,batch:batch.name,path};
              incoming.push(row);readKeys.add(key);
              if(!seen.has(key))newRecords.push(row);
            }
          } else {
            // Recheck intermediate directories to discover additions in old batches.
            stack.push({handle:child,path});
          }
        }
      }
    }
  }
  check();
  const inScope=row=>{
    const [category,rowYear,batch]=row.path.replace(/\//g,'\\').split('\\');
    const date=batch?.match(/^(20\d{6})/)?.[1];
    return rowYear===String(year)&&date&&validDate(date)&&ranges.some(range=>
      range.name.toLowerCase()===category.toLowerCase()&&date>=range.start&&date<=range.end);
  };
  const removed=mode==='full'?existing.filter(row=>inScope(row)&&!readKeys.has(pathKey(row.path))).length:0;
  const base=mode==='full'?existing.filter(row=>!inScope(row)):existing;
  return {records:mergeRecords(base,incoming).records,added:newRecords.length,newRecords,
    removed,visited,matched,counts,mode};
}
