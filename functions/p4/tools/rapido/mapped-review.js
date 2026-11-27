const text=v=>v==null?'':String(v).trim();
const raw=v=>v==null?'':String(v);
export const MAPPED_RULE_VERSION='2026-10-23-manual-v10-brand-year-space';
const columnLetter=i=>{let out='';for(i++;i>0;i=Math.floor((i-1)/26))out=String.fromCharCode(65+(i-1)%26)+out;return out;};
const columns=['商家编码','货号','年度','颜色','颜色2','尺寸','尺寸2','尺寸2','吊牌价','标题','所属分类','所属分类2','性别'];
const flat=sheets=>new Map(sheets.map(s=>[s.sheet,Object.assign({},...s.rows)]));
const normTitle=v=>text(v).replace(/\s+/g,' ');
const titleKey=v=>normTitle(v).replace(/\s/g,'');
function colorWords(rules){
  const s=rules.get('颜色编码&规格值')||{};
  return [...new Set(['藏蓝色',...Object.entries(s).filter(([k,v])=>/^(C|L)\d+$/.test(k)&&typeof v==='string'&&k!=='L3'&&v!=='颜色规格值').map(([,v])=>v.trim())])].sort((a,b)=>b.length-a.length);
}
export function expectedTitle(original,ruleSheets){
  const rules=flat(ruleSheets),colors=colorWords(rules);
  let t=normTitle(original).replace(/【新品】/g,'').trim();
  const brand=t.search(/BEANPOLE|RAPIDO/i);
  if(brand<0)return {expected:null,reason:'原始标题未识别到品牌位置，无法可靠区分前置卖点。'};
  let prefix=t.slice(0,brand).trim(),body=t.slice(brand).trim();
  for(const color of colors)prefix=prefix.split(color).join('');
  prefix=prefix.replace(/【\s*】/g,'').trim();
  if(prefix.replace(/【[^【】]*】/g,'').includes('【')||prefix.replace(/【[^【】]*】/g,'').includes('】'))return {expected:null,reason:'前置卖点括号不完整，请人工确认。'};
  // Keep existing bracketed selling points; bracket any remaining prefix as a unit.
  const parts=prefix.match(/【[^【】]+】|[^【】]+/g)||[];
  prefix=parts.map(p=>p.trim()).filter(Boolean).map(p=>p.startsWith('【')?p:`【${p}】`).join('');
  for(const color of colors)body=body.split(color).join('');
  // Normalize the four explicitly confirmed season labels, preserving the year.
  const seasons={'秋季':'秋冬','冬季':'秋冬','春季':'春夏','夏季':'春夏'};
  body=body.replace(/((?:20\d{2}|\d{2})(?:年)?)(春夏|秋冬|春季|夏季|秋季|冬季|春|夏|秋|冬)(新款)?/g,(_,year,season)=>year+(seasons[season]||season)+'新款');
  body=body.replace(/(?:新款){2,}/g,'新款');
  body=body.replace(/([^\s\d])(?=(?:20\d{2}|\d{2})(?:年)?(?:春|夏|秋|冬))/g,'$1 ');
  if(!/(?:20\d{2}|\d{2})(?:年)?(?:春夏|秋冬|春季|夏季|秋季|冬季|春|夏|秋|冬)新款/.test(body))return {expected:null,reason:'未识别出明确年份与季节，不能猜测“新款”的插入位置。'};
  return {expected:normTitle((prefix?prefix+' ':'')+body),reason:'删除【新品】；品牌前卖点用【】包裹；秋季、冬季统一为秋冬，春季、夏季统一为春夏；季节后添加新款；去除颜色名称；保留原年份、品牌及其他款式信息。'};
}
function originalTable(sheets){
  const found=[];
  for(const s of sheets||[])for(let i=0;i<Math.min(s.rows.length,40);i++){
    const h=(s.rows[i]||[]).map(text);
    if(!['商家编码','货号','标题','吊牌价'].every(x=>h.includes(x))||h.includes('颜色2'))continue;
    const all=s.rows.slice(i+1).map((v,j)=>({sheet:s.name,row:i+j+2,get:n=>v[h.indexOf(n)],v})).filter(r=>r.v.some(x=>text(x)));
    const aggregates=all.filter(r=>text(r.get('一口价/SKU名称'))==='一口价'&&!text(r.get('SKU ID')));
    found.push({rows:all.filter(r=>!aggregates.includes(r)),aggregateCount:aggregates.length});break;
  }
  if(found.length>1)throw Error('原始品牌数据表不唯一，请只提供本批原始数据。');
  return found[0]||null;
}
function group(rows,fn){const m=new Map();for(const row of rows){const k=text(fn(row));if(!m.has(k))m.set(k,[]);m.get(k).push(row);}return m;}
function unique(items){const distinct=new Map(items.filter(x=>x.value!=null).map(x=>[JSON.stringify(x.value),x]));return distinct.size===1?[...distinct.values()][0]:null;}
function extendSize(sheet,cols,size){
  if(!cols||!/^\d{3}$/.test(size))return null;
  const points=[];
  for(let row=4;row<=100;row++){
    const key=text(sheet[`${cols[0]}${row}`]);if(!/^\d{3}$/.test(key))continue;
    const values=cols.slice(1).map(col=>text(sheet[`${col}${row}`]).match(/^(\d{3})\/(\d{2,3})([A-Z])\((\d{2,3})\)$/));
    if(values.some(v=>!v||Number(v[4])!==Number(key)))return null;
    points.push({key:Number(key),row,values});
  }
  points.sort((a,b)=>a.key-b.key);if(points.length<3)return null;
  const first=points[0],second=points[1],last=points.at(-1),keyStep=second.key-first.key;
  if(keyStep<=0||Number(size)<=last.key)return null;
  const steps=(Number(size)-last.key)/keyStep;if(!Number.isInteger(steps))return null;
  const increments=[0,1].map(i=>[Number(second.values[i][1])-Number(first.values[i][1]),Number(second.values[i][2])-Number(first.values[i][2])]);
  if(increments.some(([height,body])=>height<=0||body<=0))return null;
  for(let p=1;p<points.length;p++){
    if(points[p].key-points[p-1].key!==keyStep)return null;
    for(let i=0;i<2;i++)if(points[p].values[i][3]!==first.values[i][3]||Number(points[p].values[i][1])-Number(points[p-1].values[i][1])!==increments[i][0]||Number(points[p].values[i][2])-Number(points[p-1].values[i][2])!==increments[i][1])return null;
  }
  const value=last.values.map((v,i)=>`${Number(v[1])+steps*increments[i][0]}/${Number(v[2])+steps*increments[i][1]}${v[3]}(${String(Number(size)).padStart(v[4].length,'0')})`);
  return {value,ref:`尺码编码&规格值!${cols[0]}${first.row}:${cols[2]}${last.row}；表内无 ${size}，按该组连续递增规律向后推算（尺码每次 +${keyStep}，两列身高/围度分别 +${increments.map(v=>v.join('/')).join('、')}）。`};
}
function lookups(rules,prefix,category,size,mode){
  const s=rules.get('尺码编码&规格值')||{},c=rules.get('商品所属分类id')||{};
  const catCols={BC:['B','C','D'],BF:['E','F','G'],BO:['H','I','J'],CP:['K','L','M'],CN:['N','O','P'],CK:['Q','R','S'],CQ:['Q','R','S'],VP:['T','U','V'],VN:['W','X','Y'],VK:['Z','AA','AB'],VQ:['Z','AA','AB']}[prefix];
  let sizeCols=prefix==='BF'?(mode==='old'?['Z','AA','AB']:['T','U','V']):prefix==='BC'?(mode==='old'?['W','X','Y']:['Q','R','S']):null;
  const lower=['21','25','27','77','78'].includes(category);
  if(['CN','VN'].includes(prefix))sizeCols=lower?['E','F','G']:['B','C','D'];
  if(['CP','VP'].includes(prefix))sizeCols=lower?['K','L','M']:['H','I','J'];
  if(['CQ','VQ'].includes(prefix))sizeCols=['N','O','P'];
  const sizes=[],cats=[];
  if(sizeCols)for(let i=4;i<=100;i++)if(text(s[`${sizeCols[0]}${i}`])===size)sizes.push({value:[s[`${sizeCols[1]}${i}`],s[`${sizeCols[2]}${i}`]],ref:`尺码编码&规格值!${sizeCols[0]}${i}:${sizeCols[2]}${i}`});
  if(catCols)for(let i=3;i<=100;i++)if(text(c[`${catCols[0]}${i}`])===category)cats.push({value:c[`${catCols[2]}${i}`],ref:`商品所属分类id!${catCols[0]}${i}:${catCols[2]}${i}`});
  return {size:sizes.length?unique(sizes):extendSize(s,sizeCols,size),category:unique(cats)};
}
export function reviewMapped({brand,processed=brand,ruleSheets,sizeMode='new'},prepare){
  const table=prepare(processed),original=originalTable(brand),rules=flat(ruleSheets),rows=group(table.rows,r=>r.v[0]);
  const source=original?group(original.rows,r=>r.get('商家编码')):new Map();
  const report={task:2,ruleVersion:MAPPED_RULE_VERSION,sizeMode,results:[],sourceCount:0,skuCount:rows.size,matchedCount:0,sourceRows:original?.rows.length??table.rows.length,targetRows:table.rows.length,aggregateCount:original?.aggregateCount??0,notices:[],supplemental:0,hasOriginal:!!original};
  const add=r=>report.results.push({id:report.results.length+1,...r});
  const colors=rules.get('颜色编码&规格值')||{};
  for(const [sku,list] of rows){
    const row=list[0],v=row.v,sourceCell={sheet:row.sheet,row:row.row,cell:`${columnLetter(row.columnMap?.[0]??0)}${row.row}`};
    if(!sku||list.length>1){add({key:text(v[1])||'（空货号）',sku,field:'A 商家编码',status:sku?'冲突':'待确认',source:sourceCell,target:sourceCell,reason:sku?'人工映射表存在重复商家编码，不能只取第一行。':'没有商家编码，无法独立复核映射。'});continue;}
    if(!/^[A-Za-z0-9]{10}(?:[A-Za-z0-9]{3}|[A-Za-z0-9])$/.test(sku)){add({key:text(v[1]),sku,field:'A 商家编码',expected:'9 位货号 + 第 10 位颜色 + 末尾 3 位或 1 位尺码',actual:sku,status:'待确认',source:sourceCell,target:sourceCell,reason:'编码不满足已确认的位数结构，不能猜测颜色、尺码位置。'});continue;}
    report.matchedCount++;
    const style=sku.slice(0,9),prefix=sku.slice(0,2),category=sku.slice(4,6),color=sku.slice(9,10),size=sku.slice(10),mapped=lookups(rules,prefix,category,size,sizeMode);
    const colorChoices=[];for(let i=3;i<=100;i++)if(text(colors[`D${i}`])===color||text(colors[`B${i}`])===color)colorChoices.push({value:colors[`C${i}`],ref:`颜色编码&规格值!B${i}:D${i}`});
    const colorName=unique(colorChoices);
    const title=expectedTitle(v[9],ruleSheets);
    title.reason='仅检查人工映射表当前标题是否符合已确认格式规则，不与其他工作表的原始标题逐字对照；品牌名与年份之间需要空格，卖点括号与品牌名之间不要求空格，其他空格数量差异不单独判错。'+title.reason;
    const expected=[sku,style,null,color==='0'?'10':color,colorName?.value??null,size,mapped.size?.value[0]??null,mapped.size?.value[1]??null,null,title.expected,category,mapped.category?.value??null,prefix];
    const reasons=['商家编码为本次独立取码依据，校验已确认的编码结构','商家编码前 9 位货号','','商家编码第 10 位；0 和 10 等同象牙色',colorName?.ref||'颜色表无唯一对应，不能猜测','商家编码末尾三位或一位，保留前导零',mapped.size?.ref||'尺码表无唯一对应，请确认品牌及尺码体系',mapped.size?.ref||'规格名从尺码表独立取得，不直接与 G 列互相验证','',title.reason,'商家编码第 5、6 位，不取人工 K 列作为依据',mapped.category?.ref||'按商家编码前两位和第 5、6 位查商品所属分类id，未找到唯一对应','商家编码前两位；此列为 BF、CN 等代码'];
    for(let i=0;i<13;i++){
      if(i===2||i===8)continue; // 年度不推定；吊牌价采用品牌给定值，本模块不核对。
      const actualCol=row.columnMap?.[i]??i;
      let actual=v[i],exp=expected[i],status;
      if(exp==null)status='待确认';
      else if(i===3&&color==='0')status=['0','10'].includes(text(actual))?'一致':'不一致';
      else if(i===11)status=text(actual)!==''&&Number(exp)===Number(actual)?'一致':'不一致';
      else if(i===9)status=titleKey(exp)===titleKey(actual)?'一致':'不一致';
      else status=raw(exp)===raw(actual)?'一致':'不一致';
      if(actual==='#未缓存结果'){status='待确认';reasons[i]+='；该单元格公式没有缓存结果，需在 Excel 重算并保存后复核。';}
      else if(/^#(?:N\/A|REF!|VALUE!|DIV\/0!|NAME\?|NUM!|NULL!|SPILL!|CALC!)/.test(raw(actual))){status='不一致';reasons[i]+=`；待核对单元格为 Excel 错误值 ${actual}，不能判为正确映射。`;}
      if(i===9){
        const t=text(actual),violations=[];
        if(!t)violations.push('标题为空');
        if(t.includes('【新品】'))violations.push('仍含【新品】');
        const brandAt=t.search(/BEANPOLE|RAPIDO/i),body=brandAt<0?'':t.slice(brandAt),year=body.match(/(?:20\d{2}|\d{2})(?:年)?(?:春夏|秋冬|春季|夏季|秋季|冬季|春|夏|秋|冬)/);
        if(year&&year.index>0&&!/\s/.test(body[year.index-1]))violations.push('品牌名与年份之间需要加空格');
        if(/(?:20\d{2}|\d{2})(?:年)?(?:春夏|秋冬|春季|夏季|秋季|冬季|春|夏|秋|冬)(?![春夏秋冬季新])/.test(t))violations.push('季节后未加新款');
        const rewritten=expectedTitle(t,ruleSheets);
        if(rewritten.expected&&titleKey(t)!==titleKey(rewritten.expected))violations.push('季节统一、卖点括号、颜色移除或新款格式不符合规则');
        if(violations.length){status='不一致';reasons[i]=violations.join('；')+'。仅按已确认标题规则检查，不从原始表补入额外文字。';}
      }
      if(actualCol<0){status='待确认';actual=null;reasons[i]=`人工映射表缺少「${columns[i]}」列，其余已识别字段继续复核。`;}
      add({key:style,sku,field:`${actualCol<0?'缺列':columnLetter(actualCol)} ${columns[i]}`,expected:exp,actual,status,sourceFileRole:'mapped',source:i===9?{sheet:row.sheet,row:row.row,...(actualCol<0?{}:{cell:`${columnLetter(actualCol)}${row.row}`})}:sourceCell,target:{sheet:row.sheet,row:row.row,...(actualCol<0?{}:{cell:`${columnLetter(actualCol)}${row.row}`})},reason:reasons[i]});
    }
  }
  if(original)for(const [sku,list] of source)if(!rows.has(sku))add({key:text(list[0].get('货号')),sku,field:'SKU 完整性',status:'缺失',source:{sheet:list[0].sheet,row:list[0].row},reason:'原始商品 SKU 没有出现在人工映射表中。'});
  report.sourceCount=new Set(report.results.filter(r=>r.sku).map(r=>r.key)).size;
  report.counts=Object.fromEntries(['一致','不一致','缺失','冲突','待确认'].map(s=>[s,report.results.filter(r=>r.status===s).length]));report.mainCount=report.results.length;
  return report;
}
