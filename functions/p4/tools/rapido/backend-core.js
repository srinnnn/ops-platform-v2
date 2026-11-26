import {prepare,review,headerKey,norm,blank,number} from './core.js';
export const BACKEND_VERSION='20261023-5-golf-title';
const colName=i=>{let t='';for(i++;i;i=Math.floor((i-1)/26))t=String.fromCharCode(65+(i-1)%26)+t;return t;};
function table(sheets,required,label){
  const tables=[];
  for(const s of sheets){
    const at=s.rows.slice(0,40).findIndex(row=>required.every(h=>row.map(headerKey).includes(h)));
    if(at<0)continue;
    const headers=s.rows[at].map(headerKey),full=s.rows[at].map(norm);
    if(headers.some((h,i)=>h&&headers.indexOf(h)!==i))throw Error(label+'存在重复表头，无法唯一对应。');
    const rows=s.rows.slice(at+1).map((v,i)=>({v,sheet:s.name,row:at+i+2,headers,full})).filter(r=>r.v.some(v=>!blank(v)));
    tables.push({headers,full,rows});
  }
  if(!tables.length)throw Error(label+'未识别到表头：'+required.join('、'));
  return {rows:tables.flatMap(t=>t.rows)};
}
const get=(r,h)=>r.v[r.headers.indexOf(h)];
const pos=(r,h)=>({sheet:r.sheet,row:r.row,...(r.headers.includes(h)?{cell:colName(r.headers.indexOf(h))+r.row}:{})});
function index(rows,h){const m=new Map();for(const r of rows){const k=norm(get(r,h));if(!m.has(k))m.set(k,[]);m.get(k).push(r);}return m;}
function golfTitle(value){
  const title=String(value??''),brand=title.indexOf('RAPIDO');if(brand<0)return null;
  const prefix=title.slice(0,brand),body=title.slice(brand+6),series=[...body.matchAll(/(?<![A-Za-z])GOLF(?![A-Za-z])/g)];
  if(series.length!==1)return null;
  const at=series[0].index,remaining=(body.slice(0,at)+body.slice(at+4)).replace(/^\s+/,'');
  return prefix+'RAPIDO GOLF'+remaining;
}
function minute(v){
  if(typeof v==='number'&&Number.isFinite(v)){const d=new Date(Math.round((v-25569)*86400000));return Number.isFinite(d.getTime())?d.toISOString().slice(0,16):null;}
  const m=norm(v).match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::\d{1,2})?$/);
  if(!m)return null;
  const d=new Date(Date.UTC(+m[1],+m[2]-1,+m[3],+m[4],+m[5]));
  if(d.getUTCFullYear()!==+m[1]||d.getUTCMonth()!==+m[2]-1||d.getUTCDate()!==+m[3]||+m[4]>23||+m[5]>59)return null;
  return `${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}T${m[4].padStart(2,'0')}:${m[5].padStart(2,'0')}`;
}
export function reviewBackend({backend,listing,price,commission,follow,mapping={'1':'跟随规则'}}){
  if(!listing&&!price&&!commission&&!follow)throw Error('请至少提供一份本批复核依据表。');
  const b=table(backend,['款号','SKU'],'后台商品导出表'),bySKU=index(b.rows,'SKU'),byStyle=index(b.rows,'款号');
  const priceRows=price?table(price,['商品货号','销售价','促销价/换购价'],'调价清单').rows:[];
  const priceIndex=index(priceRows,'商品货号');
  const results=[],notices=[],scope=new Set(),matched=new Set();
  const add=r=>results.push({id:results.length+1,...r});
  function check(kind,s,t,sourceField,targetField,type='text',extra={}){
    const original=get(s,sourceField);if(blank(original))return;
    let expected=original,actual=get(t,targetField),status='一致',reason='按'+(kind==='上架清单'?'SKU 唯一匹配':'货号匹配全部 SKU')+'，只核对依据表已填写的字段。';
    if(type==='category'){
      const header=s.full[s.headers.indexOf(sourceField)],id=norm(original);
      const options=[...header.matchAll(/(?:\(|,|，)(\d+)[:：]([^,，)]+)/g)].filter(m=>m[1]===id);
      if(options.length===1)expected=options[0][2].trim();else{status='待确认';reason='导出表只有分类名称，模板表头未提供唯一的分类 ID 对应名称。';}
    }else if(type==='bool'){
      if(norm(original)==='1')expected='是';else if(norm(original)==='0')expected='否';else{status='待确认';reason='布尔值只确认 0=否、1=是；其他值需确认。';}
    }else if(type==='sale'){status='待确认';reason='模板售卖类型代码与导出文字的对应关系尚未确认。';}
    if(!t.headers.includes(targetField)){status='待确认';reason=`后台导出缺少「${targetField}」列，无法核对。`;}
    else if(status==='一致'){
      if(type==='number')status=number(original)!==null&&number(actual)!==null&&Math.abs(number(original)-number(actual))<1e-10?'一致':'不一致';
      else if(type==='date'){const a=minute(original),v=minute(actual);status=!a||!v?'待确认':a===v?'一致':'不一致';reason='促销起止时间按年月日时分比较；日期格式和补零不影响结果。';}
      else{
        status=String(expected)===String(actual??'')?'一致':'不一致';
        if(type==='title'&&status==='不一致'&&/RAPIDO\s+GOLF(?![A-Za-z])/.test(String(actual??''))){
          const sourceTitle=golfTitle(original),backendTitle=golfTitle(actual);
          if(sourceTitle!==null&&sourceTitle===backendTitle){expected=sourceTitle;status='一致';reason='已确认高尔夫系列 GOLF 可放在 RAPIDO 后面；认可该系列标识的位置调整，其余标题文字仍逐项比较。';}
        }
      }
    }
    add({kind,key:norm(get(s,'商品货号')),sku:norm(get(t,'SKU')),field:targetField,brandValue:original,expected,actual:actual??'',source:pos(s,sourceField),target:pos(t,targetField),status,reason,...extra});
  }
  for(const r of b.rows)if(blank(get(r,'款号'))||blank(get(r,'SKU')))notices.push(`后台 ${r.sheet} 第 ${r.row} 行缺少款号或 SKU。`);
  if(listing){
    const a=table(listing,['商品货号','SKU','商品名称'],'上架清单'),ai=index(a.rows,'SKU');
    const fields=[['商品货号','款号'],['商品名称','商品名称','title'],['所属分类id,只填id号即可','商品分类','category'],['颜色编码','颜色编码'],['颜色规格值名称','颜色名称'],['尺码编码','尺码编码'],['尺码规格值名称','尺码名称'],['SKU','SKU'],['重量','重量','number'],['吊牌价','吊牌价','number'],['成本价','成本价','number'],['售卖类型【0：普通','售卖类型','sale'],['商品品牌','商品品牌代码'],['卖点描述','商品卖点'],['套装商品','套装商品','bool'],['品牌款号','品牌款号'],['强制同步库存','强制同步库存','bool']];
    // Header suffixes contain template help and may change; keep the actual column for evidence.
    for(const [sku,rows] of ai){
      const s=rows[0],key=norm(get(s,'商品货号'));if(key)scope.add(key);const targets=bySKU.get(sku)||[];
      if(!sku||rows.length!==1||targets.length!==1){add({kind:'上架清单',key,sku,field:'SKU 完整性',source:pos(s,'SKU'),status:!sku?'待确认':rows.length>1||targets.length>1?'冲突':'缺失',reason:!sku?'上架清单存在空 SKU。':rows.length>1||targets.length>1?'上架清单或导出表 SKU 重复，无法唯一匹配。':'后台导出未找到该 SKU。'});continue;}
      const t=targets[0];matched.add(t);
      if(!key)add({kind:'上架清单',key:'（空货号）',sku,field:'货号完整性',source:pos(s,'商品货号'),status:'待确认',reason:'SKU 已匹配，但依据表缺少货号，需补充确认。'});
      for(const [hint,target,type] of fields){const h=s.headers.find(x=>x===hint||x.startsWith(hint));if(h)check('上架清单',s,t,h,target,type);}
      if(key&&!priceIndex.has(key)){
        const promoField=t.headers.includes('促销价')?'促销价':'售价';
        check('上架清单',s,t,'吊牌价',promoField,'number',{reason:'本次上架清单中的货号未列入调价表，促销价默认按上架清单吊牌价核对；不使用后台吊牌价推导预期值。'});
      }
    }
  }
  if(price){
    for(const [key,rows] of priceIndex){
      const s=rows[0];if(key)scope.add(key);const targets=byStyle.get(key)||[];
      if(!key||rows.length!==1||!targets.length){add({kind:'调价清单',key,field:'货号完整性',source:pos(s,'商品货号'),status:!key?'待确认':rows.length>1?'冲突':'缺失',reason:!key?'调价清单缺少货号。':rows.length>1?'调价清单同一货号有多行，需消除重复或确认生效记录。':'后台导出未找到该货号。'});continue;}
      for(const t of targets){
        matched.add(t);
        const promoField=t.headers.includes('促销价')?'促销价':'售价';
        for(const [a,b,type] of [['销售价','吊牌价','number'],['促销价/换购价',promoField,'number'],['开始时间','促销开始时间','date'],['结束时间','促销结束时间','date']])check('调价清单',s,t,a,b,type);
      }
    }
  }
  if(commission||follow){
    const c=commission?prepare(commission,'commission'):null,f=follow?prepare(follow,'follow'):null;
    const r=review({backend:prepare(backend,'backend'),commission:c,follow:f,mapping});
    for(const s of [...(c?.rows||[]),...(f?.rows||[])])if(s.key)scope.add(s.key);
    for(const row of r.results){const {id,backend:dst,...rest}=row;add({...rest,target:dst?{sheet:dst.sheet,row:dst.row}:undefined});if(dst){const t=b.rows.find(x=>x.sheet===dst.sheet&&x.row===dst.row);if(t)matched.add(t);}}
    notices.push(...r.notices);
  }
  return {version:BACKEND_VERSION,results,notices,counts:Object.fromEntries(['一致','不一致','缺失','冲突','待确认'].map(s=>[s,results.filter(r=>r.status===s).length])),sourceCount:scope.size,matchedCount:matched.size,backendRows:b.rows.length,outsideCount:b.rows.filter(r=>!scope.has(norm(get(r,'款号')))).length};
}
