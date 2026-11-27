import {reviewMapped} from './mapped-review.js?v=brand-year-space-20261023';
const text=v=>v==null?'':String(v).trim();
const rawText=v=>v==null?'':String(v);
const key=v=>text(v).replace(/[（(【].*$/,'').replace(/[\s,，].*$/,'');
const statuses=['一致','不一致','缺失','冲突','待确认'];
export const preparedHeaders=['商家编码','货号','年度','颜色','颜色2','尺寸','尺寸2','尺寸2','吊牌价','标题','所属分类','所属分类2','性别'];
export const excelColumn=i=>{let out='';for(i++;i>0;i=Math.floor((i-1)/26))out=String.fromCharCode(65+(i-1)%26)+out;return out;};
export function preparedTable(sheets){
  const candidates=[];
  for(const s of sheets)for(let i=0;i<Math.min(40,s.rows.length);i++){
    const headers=(s.rows[i]||[]).map(v=>text(v).replace(/\s/g,''));
    if(!['商家编码','货号','颜色','颜色2','尺寸','尺寸2','标题'].every(h=>headers.includes(h)))continue;
    const seen=new Map(),columnMap=preparedHeaders.map(h=>{
      const aliases=h==='吊牌价'?['吊牌价','品牌价']:[h],matches=headers.map((v,j)=>aliases.includes(v)?j:-1).filter(j=>j>=0),used=seen.get(h)||0;seen.set(h,used+1);
      if(h!=='尺寸2'&&matches.length>1)throw Error(`${s.name} 的「${h}」有多个对应列，无法唯一识别。`);
      return matches[used]??-1;
    });
    candidates.push({name:s.name,columnMap,missing:preparedHeaders.filter((h,j)=>!['年度','吊牌价'].includes(h)&&columnMap[j]<0),rows:s.rows.slice(i+1).map((values,j)=>({row:i+j+2,v:columnMap.map(col=>col<0?null:values[col]),sheet:s.name,columnMap})).filter(r=>r.v.some(v=>text(v)))});break;
  }
  if(candidates.length!==1)throw Error(candidates.length?'识别到多张加工表，请仅保留本次要核对的一张。':'未找到加工表：需有商家编码、货号、颜色、颜色2、尺寸、尺寸2、标题；允许缺少年度列，吊牌价也可命名为品牌价。');
  return candidates[0];
}
function makeReport(task){return {task,results:[],sourceCount:0,skuCount:0,matchedCount:0,sourceRows:0,targetRows:0,aggregateCount:0,notices:[],supplemental:0};}
function add(r,row){r.results.push({id:r.results.length+1,...row});}
function finish(r){r.counts=Object.fromEntries(statuses.map(s=>[s,r.results.filter(x=>x.status===s).length]));r.mainCount=r.results.filter(x=>!x.supplemental).length;return r;}
function grouped(rows,get){const m=new Map();for(const row of rows){const k=text(get(row));const list=m.get(k)||[];list.push(row);m.set(k,list);}return m;}
function compare(report,{key,sku,field,expected,actual,source,target,reason,numeric=false,allowTitle=false}){
  let status;
  if(expected==null)status='待确认';
  else if(numeric){const a=Number(expected),b=Number(actual);status=text(actual)!==''&&Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<1e-10?'一致':'不一致';}
  else status=rawText(expected)===rawText(actual)?'一致':allowTitle?'待确认':'不一致';
  add(report,{key,sku,field,expected,actual,source,target,reason:allowTitle&&status==='待确认'?'允许人工优化名称；此处存在文字差异，单独保留待确认，不认定为粘贴错误。 '+reason:reason,status});
}
const remainingFields=['重量','成本价','售卖类型','商品品牌','卖点描述','套装商品','品牌款号','强制同步库存'];
export function reviewPreparation(options){return reviewMapped(options,preparedTable);}

function uploadTable(sheets){
  const found=[];
  for(const s of sheets)for(let i=0;i<Math.min(40,s.rows.length);i++){
    const h=(s.rows[i]||[]).map(key);if(!h.includes('商品货号')||!h.includes('SKU')||!h.includes('尺码编码'))continue;
    // Preserve full field names for the two specification-value columns.
    const full=(s.rows[i]||[]).map(text);
    const columns={style:h.indexOf('商品货号'),name:h.indexOf('商品名称'),category:h.findIndex(x=>x.startsWith('所属分类id')),color:h.indexOf('颜色编码'),colorName:full.findIndex(x=>x.replace(/\s/g,'')==='颜色规格值名称'),size:h.indexOf('尺码编码'),sizeName:full.findIndex(x=>x.replace(/\s/g,'')==='尺码规格值名称'),sku:h.indexOf('SKU'),price:h.indexOf('吊牌价')};
    const missing=Object.entries(columns).filter(([,v])=>v<0);if(missing.length)throw Error('上架模板缺少对应列：'+missing.map(([k])=>k).join('、'));
    found.push({name:s.name,headers:h,columns,rows:s.rows.slice(i+1).map((v,j)=>({v,row:i+j+2,sheet:s.name})).filter(r=>r.v.some(v=>text(v)))});break;
  }
  if(found.length!==1)throw Error('需有一张可识别的商品批量上传模板。');return found[0];
}
export function reviewTransfer({brand,upload,allowTitle=true}){
  const a=preparedTable(brand),b=uploadTable(upload),r=makeReport(3),ai=grouped(a.rows,x=>x.v[0]),bi=grouped(b.rows,x=>x.v[b.columns.sku]);
  r.allowTitle=allowTitle;
  r.sourceRows=a.rows.length;r.targetRows=b.rows.length;r.sourceCount=new Set(a.rows.map(x=>text(x.v[1]))).size;r.skuCount=bi.size;
  const mapping=[['商品货号',1,'style'],['商品名称',9,'name'],['所属分类 ID',11,'category'],['颜色编码',3,'color'],['颜色名称',4,'colorName'],['尺码编码',6,'size'],['尺码规格名',7,'sizeName'],['SKU / 商家编码',0,'sku'],['吊牌价',8,'price']];
  for(const [sku,rows] of ai){
    const targets=bi.get(sku)||[],row=rows[0],dst=targets[0],source={sheet:row.sheet,row:row.row};
    if(!sku||rows.length!==1||targets.length!==1){add(r,{key:text(row.v[1]),sku,field:'SKU 完整性',source,status:!sku?'待确认':targets.length===0?'缺失':'冲突',reason:!sku?'来源缺少 SKU。':!targets.length?'上架模板未找到该 SKU。':'来源或模板出现重复 SKU，无法唯一匹配。'});continue;}r.matchedCount++;
    for(const [field,sc,k] of mapping){const col=b.columns[k],sourceCol=row.columnMap[sc];compare(r,{key:text(row.v[1]),sku,field,expected:row.v[sc],actual:dst.v[col],source:{...source,...(sourceCol<0?{}:{cell:`${excelColumn(sourceCol)}${row.row}`})},target:{sheet:dst.sheet,row:dst.row,cell:`${excelColumn(col)}${dst.row}`},reason:sourceCol<0?'加工表缺少该字段，无法核对。':'按 SKU 唯一匹配后核对字段；不依赖两表行序。',numeric:k==='price',allowTitle:allowTitle&&k==='name'});}
  }
  for(const [sku,rows] of bi)if(!ai.has(sku))add(r,{key:text(rows[0].v[b.columns.style]),sku,field:'SKU 完整性',target:{sheet:rows[0].sheet,row:rows[0].row},status:sku?'不一致':'待确认',reason:sku?'上架模板多出来源表没有的 SKU。':'上架模板存在没有 SKU 的有值行。'});
  for(const field of remainingFields){
    const col=b.headers.findIndex(h=>h===field),vals=new Map();
    for(const row of b.rows){const v=col<0?'（缺列）':text(row.v[col])||'（空白）';vals.set(v,(vals.get(v)||0)+1);}
    const actual=[...vals].map(([v,count])=>`${v} × ${count} 行`).join('；');
    const target={sheet:b.name,row:col>=0&&b.rows.length?b.rows[0].row:1};
    if(col>=0&&b.rows.length)target.cell=`${String.fromCharCode(65+col)}${b.rows[0].row}:${String.fromCharCode(65+col)}${b.rows.at(-1).row}`;
    add(r,{key:'全批次',field,status:'待确认',supplemental:true,expected:'来源未提供该设置',actual,target,reason:field==='强制同步库存'?'模板 1 表示强制同步库存；本批是否应为 1 尚未确认，不能以教程示例代替运营要求。':field==='售卖类型'?'来源无对应列；模板注明空白默认为普通(0)，此处展示默认含义，未推定本批业务要求。':'加工表没有此字段，单独展示模板实际填写内容，保留待确认，不自动判错或判为一致。'});
  }
  r.supplemental=remainingFields.length;return finish(r);
}
