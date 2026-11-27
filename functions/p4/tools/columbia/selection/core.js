/* Sales calculation engine. Amounts are integer cents throughout. */
(function (root) {
  'use strict';
  const REGIONS = ['东区', '南区', '北区', 'HQ'];
  const STORE_TYPES = ['正价店','奥莱店','官方商城','未细分','待分类'];
  const DEFAULT_RULES = {东区:['上海','杭州','无锡','苏州'],南区:['广州','广西','佛山','贵阳','重庆','南宁','桂林','柳州'],北区:['北京','天津'],HQ:['Columbia官方商城']};
  const REQUIRED = ['订单编号','订单状态','支付状态','销售组织','商品名称','商品数量','商品规格','实收金额','售后状态'];
  const ORDER_FIELDS = ['订单编号','订单状态','支付状态','销售组织'];
  const str = x => x == null ? '' : String(x).trim();
  const skuFromName = name => str(name).match(/([A-Za-z]+(?:-[A-Za-z0-9]+)*\d+)$/)?.[1].toUpperCase() || '';
  function money(x) {
    const s = str(x).replace(/[,，￥¥\s]/g, '');
    if (!/^[+-]?\d+(?:\.\d{1,2})?$/.test(s)) return null;
    const negative = s.startsWith('-');
    const [a,b=''] = s.replace(/^[+-]/,'').split('.');
    const value = Number(a)*100 + Number(b.padEnd(2,'0'));
    return Number.isSafeInteger(value) ? (negative ? -value : value) : null;
  }
  function regionFor(store, rules) {
    const matches = REGIONS.filter(r => rules[r].some(k => str(k) && store.toLowerCase().includes(str(k).toLowerCase())));
    return matches.length === 1 ? matches[0] : '待归区';
  }
  function colorFor(value) {
    const match = str(value).match(/(?:颜色|色号)\s*[:：]\s*([^,，;；]+)/);
    const raw = str(match?.[1]);
    if (!raw) return {code:'', key:'unknown'};
    const parts = raw.match(/^(\d+|[A-Za-z]+\d+)\s*(.*)$/);
    return parts ? {code:parts[1], key:parts[1]} : {code:'', key:'unknown'};
  }
  function storeTypeFor(store) {
    const s=str(store), regular=s.includes('正价'), outlet=s.includes('奥莱');
    if(s==='广州中怡特卖店')return '未细分';
    if (regular && outlet) return '待分类';
    if (regular) return '正价店';
    if (outlet) return '奥莱店';
    if (s.toLowerCase().includes('columbia官方商城')) return '官方商城';
    return '待分类';
  }
  function analyze(matrix, rules=DEFAULT_RULES, options={missingSku:'name',points:'exclude'}) {
    const headerIndex = matrix.findIndex((r,i) => i < 30 && r.map(str).includes('商品名称') && r.map(str).includes('实收金额'));
    if (headerIndex < 0) throw new Error('未找到商品表头。请选择包含“商品名称”和“实收金额”的原始订单明细工作表。');
    const headers = Array.from(matrix[headerIndex],str);
    const missing = REQUIRED.filter(h => !headers.includes(h));
    if (missing.length) throw new Error('缺少必要列：'+missing.join('、')+'。请上传完整的后台订单导出表。');
    const duplicates = REQUIRED.filter(h => headers.filter(x => x===h).length>1);
    if (duplicates.length) throw new Error('表头存在重名列：'+duplicates.join('、')+'，请检查原表。');
    const index = Object.fromEntries(headers.map((h,i)=>[h,i]));
    const products = new Map(), included=[], excluded=[], issues=[];
    let order=null, sourceRows=0, inheritedRows=0;
    for (let i=headerIndex+1;i<matrix.length;i++) {
      const cells=matrix[i];
      if (!cells.some(v=>str(v)!=='')) { order=null; continue; }
      const get = h => str(cells[index[h]]);
      sourceRows++;
      const explicitId=get('订单编号');
      if (explicitId) {
        const previous = order?.['订单编号']===explicitId ? order : null;
        order=Object.fromEntries(ORDER_FIELDS.map(h=>[h,get(h)||previous?.[h]||'']));
      }
      const values=Object.fromEntries(ORDER_FIELDS.map(h=>[h,get(h)||(!explicitId ? order?.[h] : '')||'']));
      const row = {row:i+1,order:values['订单编号'],sku:get('商品编码'),name:get('商品名称'),store:values['销售组织'],status:values['订单状态'],payment:values['支付状态'],after:get('售后状态'),quantityRaw:get('商品数量'),amountRaw:get('实收金额'),spec:get('商品规格')};
      row.originalSku=row.sku;
      row.sku=skuFromName(row.name);
      if (!explicitId && order) inheritedRows++;
      const reasons=[];
      if (row.payment==='未支付' || row.status==='待支付') reasons.push('未支付');
      if (row.status==='已取消') reasons.push('已取消');
      if (row.after==='已退款') reasons.push('已退款');
      if (row.after==='售后中') reasons.push('售后中');
      const pointsMatch=row.amountRaw.match(/^(\d+(?:\.\d{1,2})?)\s*[+＋]\s*\d+(?:\.\d+)?\s*积分$/);
      if (pointsMatch && money(pointsMatch[1])===0 && options.points!=='include') reasons.push('纯积分兑换（当前设置）');
      if (reasons.length) { excluded.push({...row,reasons}); continue; }
      const errors=[];
      if (!row.order) errors.push('缺少订单编号，无法确定订单归属');
      if (!row.sku && options.missingSku==='exclude') errors.push('缺少货号（当前设置不计入）');
      if (!row.name) errors.push('缺少商品名称');
      if (row.payment!=='已支付') errors.push('支付状态未识别：'+(row.payment||'空白'));
      if (!row.status) errors.push('订单状态为空');
      if (row.after && !['已取消','已关闭','售后关闭','已撤销'].includes(row.after)) errors.push('售后状态待确认：'+row.after);
      const qty=Number(row.quantityRaw), cents=money(pointsMatch?pointsMatch[1]:row.amountRaw);
      if (!row.quantityRaw || !Number.isSafeInteger(qty) || qty<=0) errors.push('商品数量须为正整数');
      if (cents===null || cents<0) errors.push('实收金额为空、无效或为负数');
      if (errors.length) { issues.push({...row,type:'未计入',reason:errors.join('；')}); continue; }
      const region=regionFor(row.store,rules), color=colorFor(row.spec), storeType=storeTypeFor(row.store);
      const item={...row,qty,cents,region,color,storeType};
      included.push(item);
      if (!row.sku) issues.push({...row,type:'已计入',reason:'商品名称末尾未识别到款号，按名称暂列，请确认货号'});
      if (pointsMatch) issues.push({...row,type:'已计入',reason:'含积分支付，仅现金部分计入实收金额'});
      if (region==='待归区') issues.push({...row,type:'已计入',reason:'门店未匹配到唯一地区，请调整区域规则'});
      if (storeType==='待分类') issues.push({...row,type:'已计入',reason:'门店类型未明确标注正价或奥莱，已列为待分类：'+row.store});
      if (!color.code) issues.push({...row,type:'已计入',reason:'原表缺少可识别的色号，请确认；未推测具体颜色'});
      const productKey=row.sku?'sku:'+row.sku:'name:'+row.name;
      if (!products.has(productKey)) products.set(productKey,{key:productKey,sku:row.sku,name:row.name,names:new Set(),qty:0,cents:0,regions:{},channels:new Map(),details:new Map()});
      const p=products.get(productKey); p.names.add(row.name); p.qty+=qty; p.cents+=cents;
      if (!Number.isSafeInteger(p.cents) || !Number.isSafeInteger(p.qty)) throw new Error('汇总值超出安全数值范围，请拆分文件。');
      if (!p.regions[region]) p.regions[region]={qty:0,cents:0};
      p.regions[region].qty+=qty; p.regions[region].cents+=cents;
      const channelKey=JSON.stringify([region,storeType]);
      if (!p.channels.has(channelKey)) p.channels.set(channelKey,{region,storeType,qty:0,cents:0});
      p.channels.get(channelKey).qty+=qty; p.channels.get(channelKey).cents+=cents;
      const key=JSON.stringify([region,storeType,color.key]);
      if (!p.details.has(key)) p.details.set(key,{region,storeType,code:color.code,qty:0,cents:0});
      const d=p.details.get(key); d.qty+=qty; d.cents+=cents;
    }
    const regions=[...REGIONS,'待归区'];
    const byChannel=(a,b)=>regions.indexOf(a.region)-regions.indexOf(b.region)||STORE_TYPES.indexOf(a.storeType)-STORE_TYPES.indexOf(b.storeType);
    const list=[...products.values()].sort((a,b)=>b.cents-a.cents || a.sku.localeCompare(b.sku)).map(p=>({...p,names:[...p.names],channels:[...p.channels.values()].sort(byChannel),details:[...p.details.values()].sort((a,b)=>byChannel(a,b)||b.qty-a.qty||a.code.localeCompare(b.code))}));
    const total={qty:included.reduce((s,r)=>s+r.qty,0),cents:included.reduce((s,r)=>s+r.cents,0)};
    if (!Number.isSafeInteger(total.cents) || !Number.isSafeInteger(total.qty)) throw new Error('汇总值超出安全数值范围，请拆分文件。');
    return {products:list,included,excluded,issues,total,sourceRows,inheritedRows,invalidRows:issues.filter(x=>x.type==='未计入').length,headerRow:headerIndex+1};
  }
  function selectProducts(products,{query='',region='',storeType=''}={}){
    query=str(query).toLowerCase();
    return products.filter(p=>!query||p.sku.toLowerCase().includes(query)||p.names.some(n=>n.toLowerCase().includes(query))).map(p=>{
      const matches=c=>(!region||c.region===region)&&(!storeType||c.storeType===storeType);
      const channels=p.channels.filter(matches), details=p.details.filter(matches), regions={};
      for(const c of channels){if(!regions[c.region])regions[c.region]={qty:0,cents:0};regions[c.region].qty+=c.qty;regions[c.region].cents+=c.cents;}
      return {...p,channels,details,regions,qty:channels.reduce((n,c)=>n+c.qty,0),cents:channels.reduce((n,c)=>n+c.cents,0)};
    }).filter(p=>p.channels.length).sort((a,b)=>b.cents-a.cents||a.sku.localeCompare(b.sku));
  }
  function salesDescription(product){
    return product.channels.filter(c=>c.qty>0).map(c=>{
      const label=c.region+(c.storeType==='未细分'?'（未细分）':c.storeType==='待分类'?'（门店类型待分类）':c.storeType);
      const colors=product.details.filter(d=>d.region===c.region&&d.storeType===c.storeType&&d.qty>0).map(d=>{
        const color=d.code||'未提供色号';
        return color+'售出'+d.qty+'件';
      }).join('、');
      return label+'共销售'+c.qty+'件，其中'+colors+'。';
    }).join('\n');
  }
  function reportTables(products){
    return [
      {name:'商品销售汇总',headers:['货号','商品名称','总销量','实收金额','区域销量说明'],rows:products.map(p=>[p.sku||'待补充',p.name,p.qty,p.cents/100,salesDescription(p)]),money:[3],wrap:[1,4],widths:[19,48,12,18,100]},
      {name:'区域门店汇总',headers:['货号','商品名称','销售区域','门店类型','销售件数','实收金额'],rows:products.flatMap(p=>p.channels.map(c=>[p.sku||'待补充',p.name,c.region,c.storeType,c.qty,c.cents/100])),money:[5],widths:[19,62,13,15,13,18]},
      {name:'区域颜色明细',headers:['货号','商品名称','销售区域','门店类型','色号','销量','实收金额'],rows:products.flatMap(p=>p.details.map(d=>[p.sku||'待补充',p.name,d.region,d.storeType,d.code,d.qty,d.cents/100])),money:[6],widths:[19,62,13,15,13,13,18]}
    ];
  }
  function exportTables(products){return reportTables(products).slice(0,1);}
  root.SalesCore={REGIONS,STORE_TYPES,DEFAULT_RULES,analyze,money,regionFor,colorFor,storeTypeFor,selectProducts,reportTables,salesDescription,exportTables,skuFromName};
})(globalThis);
