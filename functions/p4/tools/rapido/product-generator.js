import {reviewMapped} from './mapped-review.js?v=brand-year-space-20261023';

const text=v=>String(v??'').trim();
export const generatedHeaders=['商家编码','货号','颜色','颜色2','尺寸','尺寸2','尺寸2','吊牌价','标题','所属分类','所属分类2','性别'];
const aliases=[['商品编码','商家编码','SKU'],['标题','商品标题','商品名称'],['吊牌价','品牌价']];
const keep=[0,1,3,4,5,6,7,8,9,10,11,12];
export function generateProducts({sheets,ruleSheets,sizeMode='new'}){
  const tables=[];
  for(const sheet of sheets)for(let at=0;at<Math.min(sheet.rows.length,40);at++){
    const headers=sheet.rows[at].map(text),indices=aliases.map(names=>headers.flatMap((h,i)=>names.includes(h)?[i]:[]));
    if(indices.some(list=>!list.length))continue;
    if(indices.some(list=>list.length!==1))throw Error(`${sheet.name} 的输入表头重复或含多个编码/标题/价格列，请仅保留三项输入。`);
    const rows=sheet.rows.slice(at+1).map((values,i)=>{
      const v=Array(13).fill('');v[0]=text(values[indices[0][0]]);v[9]=values[indices[1][0]]??'';v[8]=values[indices[2][0]]??'';
      return {sheet:sheet.name,row:at+i+2,v};
    }).filter(r=>[r.v[0],r.v[8],r.v[9]].some(v=>text(v)));
    tables.push({rows});break;
  }
  if(tables.length!==1)throw Error(tables.length?'找到多张输入表，请只保留本批的一张三列表。':'未找到商品编码、标题、吊牌价三列表头（编码也支持商家编码或 SKU，价格也支持品牌价）。');
  const rows=tables[0].rows;if(!rows.length)throw Error('输入表没有商品数据。');
  const report=reviewMapped({brand:[],processed:[],ruleSheets,sizeMode},()=>({rows}));
  const index=new Map(rows.map(r=>[`${r.sheet}:${r.row}`,r])),issues=[];
  for(const result of report.results){
    const source=result.target||result.source,row=index.get(`${source.sheet}:${source.row}`);
    const col=result.field.match(/^([A-M]) /)?.[1],i=col?col.charCodeAt(0)-65:-1;
    if(row&&i>=0&&result.expected!=null)row.v[i]=result.expected;
    if(result.status==='待确认'||result.status==='冲突')issues.push({sheet:source.sheet,row:source.row,sku:result.sku,field:result.field,reason:result.reason});
  }
  const output={name:'生成商品信息',rows:[generatedHeaders,...rows.map(r=>keep.map(i=>r.v[i]))]};
  return {sheets:[output],issues,count:rows.length,sizeMode};
}
