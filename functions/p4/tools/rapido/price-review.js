const clean=v=>String(v??'').trim();
const header=v=>clean(v).replace(/\s/g,'').toUpperCase();
const col=n=>{let s='';for(n++;n;n=Math.floor((n-1)/26))s=String.fromCharCode(65+(n-1)%26)+s;return s;};
export function price(v){
  const s=clean(v).replace(/[,，]/g,'');
  return /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)&&Number.isFinite(Number(s))?Number(s):null;
}
export function priceTables(sheets,kind){
  const schemas={price:{key:['SPU'],tag:['吊牌价'],sale:['页面价']},backend:{key:['款号'],tag:['吊牌价'],sale:['售价']},time:{key:['商品货号'],start:['开始时间','开始时间(精确到时分)','开始时间（精确到时分）'],end:['结束时间','结束时间(精确到时分)','结束时间（精确到时分）']},backendTime:{key:['款号'],start:['促销开始时间'],end:['促销结束时间']}};
  const fields=schemas[kind];
  const tables=[];
  for(const sheet of sheets){
    for(let i=0;i<Math.min(sheet.rows.length,30);i++){
      const row=sheet.rows[i],map={};
      for(const [field,names] of Object.entries(fields)){
        const indexes=Array.from(row, (v,j)=>names.includes(header(v))?j:-1).filter(j=>j>=0);
        if(indexes.length>1)throw Error(`${sheet.name} 第 ${i+1} 行存在重复表头：${names[0]}`);
        map[field]=indexes[0];
      }
      if(Object.values(map).some(v=>v===undefined))continue;
      map.sku=row.findIndex(v=>header(v)==='SKU');
      tables.push({sheet:sheet.name,date1904:!!sheet.date1904,headerRow:i+1,map,rows:sheet.rows.slice(i+1).map((values,j)=>({values,row:i+j+2})).filter(r=>r.values.some(v=>clean(v)!==''))});break;
    }
  }
  if(!tables.length)throw Error('未找到同一行的表头：'+Object.values(fields).map(names=>names[0]).join('、'));
  return tables;
}
// Compare wall-clock minutes without depending on the computer's timezone.
export function timeMinute(value,date1904=false){
  if(typeof value==='number'){
    if(!Number.isFinite(value)||value<1||(!date1904&&Math.floor(value)===60))return null;
    const serial=value+(date1904?1462:0);
    const millis=Math.round((serial-25569)*86400000)+(serial<60?86400000:0);
    const d=new Date(millis);if(!Number.isFinite(d.getTime())||d.getUTCFullYear()<1900||d.getUTCFullYear()>9999)return null;
    return d.toISOString().slice(0,16).replace('T',' ');
  }
  const m=clean(value).match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.\d+)?)?$/);
  if(!m||+m[1]<1900||+m[4]>23||+m[5]>59||+(m[6]||0)>59)return null;
  const d=new Date(Date.UTC(+m[1],+m[2]-1,+m[3],+m[4],+m[5]));
  if(d.getUTCFullYear()!==+m[1]||d.getUTCMonth()!==+m[2]-1||d.getUTCDate()!==+m[3])return null;
  return d.toISOString().slice(0,16).replace('T',' ');
}
export function reviewTimes(sourceTables,backendTables){
  const sources=new Map(),targets=new Map(),results=[];
  const pos=(t,r,f)=>`${t.sheet}!${col(t.map[f])}${r.row}`;
  const add=r=>results.push({actual:'',expected:'',target:'',source:'',sku:'',basis:'time',...r});
  for(const [tables,index,basis] of [[sourceTables,sources,true],[backendTables,targets,false]])for(const t of tables)for(const r of t.rows){
    const key=clean(r.values[t.map.key]);
    if(!key){add({key:'',field:'款号',status:'待确认',reason:'款号为空，无法匹配',[basis?'source':'target']:pos(t,r,'key')});continue;}
    const list=index.get(key)||[];list.push({t,r});index.set(key,list);
  }
  for(const [key,refs] of sources){
    const matches=targets.get(key)||[];
    if(!matches.length){add({key,field:'促销时间',status:'缺失',source:refs.map(({t,r})=>pos(t,r,'key')).join('；'),reason:'本次后台导出未找到此商品货号对应的款号'});continue;}
    for(const {t,r} of matches)for(const [f,label] of [['start','促销开始时间'],['end','促销结束时间']]){
      const raw=r.values[t.map[f]],actual=timeMinute(raw,t.date1904),values=refs.map(({t,r})=>timeMinute(r.values[t.map[f]],t.date1904));
      const source=refs.map(({t,r})=>pos(t,r,f)).join('；');
      const result={key,sku:t.map.sku>=0?clean(r.values[t.map.sku]):'',field:label,actual:actual??raw??'',expected:values.every(v=>v!==null)?[...new Set(values)].join(' / '):refs.map(({t,r})=>r.values[t.map[f]]).join(' / '),source,target:pos(t,r,f)};
      const reversed=refs.some(({t,r})=>{const a=timeMinute(r.values[t.map.start],t.date1904),b=timeMinute(r.values[t.map.end],t.date1904);return a&&b&&a>b;});
      const a=timeMinute(r.values[t.map.start],t.date1904),b=timeMinute(r.values[t.map.end],t.date1904);
      if(values.includes(null)||actual===null||reversed||(a&&b&&a>b)){add({...result,status:'待确认',reason:reversed?'依据时间起止顺序颠倒':a&&b&&a>b?'后台时间起止顺序颠倒':'时间为空、无效或公式未缓存'});continue;}
      if(new Set(values).size>1){add({...result,status:'冲突',reason:'重复商品货号的时间依据冲突'});continue;}
      add({...result,status:actual===values[0]?'一致':'不一致',reason:actual===values[0]?'时间一致（精确到分钟）':'后台促销时间与调价依据不同（精确到分钟）'});
    }
  }
  return {results,summary:{spus:targets.size,skus:backendTables.reduce((n,t)=>n+t.rows.length,0),consistent:results.filter(r=>r.status==='一致').length,issues:results.filter(r=>r.status!=='一致').length,sourceOnly:0}};
}
export function reviewPrices(priceTable,backendTable){
  const sources=new Map(),targets=new Map(),results=[];
  const add=(status,key,sku,field,actual,expected,target,source,reason)=>results.push({status,key,sku,field,actual:actual??'',expected:expected??'',target,source,reason});
  const address=(t,r,f)=>`${t.sheet}!${col(t.map[f])}${r.row}`;
  for(const [tables,index,isSource] of [[priceTable,sources,true],[backendTable,targets,false]])for(const t of tables)for(const r of t.rows){
    const key=clean(r.values[t.map.key]);
    if(!key){add('待确认','','','款号','','',isSource?'':address(t,r,'key'),isSource?address(t,r,'key'):'','款号为空，无法匹配');continue;}
    const list=index.get(key)||[];list.push({t,r});index.set(key,list);
  }
  for(const [key,entries] of targets){
    const refs=sources.get(key);
    for(const {t,r} of entries){
      const sku=t.map.sku>=0?clean(r.values[t.map.sku]):'';
      for(const [f,label] of [['tag','吊牌价'],['sale','售价 ← 页面价']]){
        const actual=r.values[t.map[f]],target=address(t,r,f);
        if(!refs){add('待确认',key,sku,label,actual,'',target,'','价格更新表中未找到此款号');continue;}
        const values=refs.map(({t,r})=>price(r.values[t.map[f]]));
        const source=refs.map(({t,r})=>address(t,r,f)).join('；');
        const expected=refs.map(({t,r})=>r.values[t.map[f]]).join(' / ');
        if(values.includes(null)){add('待确认',key,sku,label,actual,expected,target,source,'依据价格为空或不是有效非负数');continue;}
        if(new Set(values).size>1){add('冲突',key,sku,label,actual,expected,target,source,'重复 SPU 的依据价格冲突');continue;}
        const value=price(actual);
        add(value===null?'待确认':Math.abs(value-values[0])<1e-8?'一致':'不一致',key,sku,label,actual,values[0],target,source,value===null?'后台价格为空或不是有效非负数':value===values[0]?'价格一致':'后台价格与调价依据不同');
      }
    }
  }
  const absent=[...sources.keys()].filter(key=>!targets.has(key));
  return {results,summary:{spus:targets.size,skus:backendTable.reduce((n,t)=>n+t.rows.length,0),consistent:results.filter(r=>r.status==='一致').length,issues:results.filter(r=>r.status!=='一致').length,sourceOnly:absent.length},sourceOnly:absent};
}
