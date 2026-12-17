// Chrome serializes this function into the selected, already authorized document.
// Business rows stay in the isolated world. A page summary is never a task receipt.
export function readVisibleMerchant(brand, origin, identity, step) {
  const incomplete = {status:'incomplete'};
  const changed = {status:'changed'};
  if (window !== window.top || location.origin !== origin || location.username || location.password ||
      document.visibilityState !== 'visible' || !document.body ||
      /(?:^|\/)(?:login|passport|security|captcha|auth)(?:[./?#]|$)/i.test(location.pathname + location.hash)) return changed;
  const visible = node => !node.closest('[hidden],[inert],[aria-hidden="true"]') &&
    node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
  const list = (selector, root=document) => [...root.querySelectorAll(selector)].filter(visible);
  const text = node => node.innerText.replace(/\s+/gu,' ').trim();
  const unique = items => items.length===1 ? items[0] : null;
  const current = selector => list(selector).filter(node => !node.closest(
    'nav,menu,ul,ol,table,input,select,textarea,[role="menu"],[role="menuitem"],[role="listbox"],[role="option"],[role="alert"],[role="status"]'));
  if (list('input[type="password"],input[autocomplete="one-time-code"],[role=dialog],dialog[open],[aria-modal=true]').length ||
      /请先登录|安全验证|扫码登录/.test(document.body.innerText)) return incomplete;
  if (list('[aria-busy=true]').length)
    return step?.action==='read' && brand==='biore' ? {status:'waiting'} : incomplete;
  const preview = (kind, rows, info={}) => ({status:'preview',kind,count:rows.length,complete:false,...info});

  if (brand === 'biore') {
    const seller = origin==='https://qn.taobao.com' && location.pathname==='/home.htm/coupon';
    const oms = origin==='https://oms4.baozun.com' && location.pathname==='/promotion/promotion-gift-list';
    if (!seller && !oms) return changed;
    const shop = unique(current(':is(header,[role="banner"]) :is([aria-label="当前店铺"],[data-current-shop],.current-shop-name)'));
    if (!shop || text(shop)!==identity || identity!==(seller?'碧柔官方旗舰店':'碧柔天猫官方旗舰店（新）')) return changed;
    if (oms) {
      // Only count visible document references. A reference proves neither a rule nor a gift.
      const main = unique(list('main'));
      if (!main || !list('button',main).some(el=>text(el)==='搜索')) return incomplete;
      const refs = new Set(text(main).match(/\bPM\d{8,30}\b/g));
      return refs.size ? preview('oms-references',[...refs]) : incomplete;
    }
    // Match the existing Bioré seller coupon grid, including its explicit page and total.
    const pane = unique(list('[role="tabpanel"]').filter(el=>list('input[placeholder="商品ID"]',el).length));
    if (!pane) return incomplete;
    const itemId = unique(list('input[placeholder="商品ID"]',pane))?.value.trim();
    const next = unique(list('button[aria-label*="下一页"]',pane));
    const page = Number(next?.getAttribute('aria-label')?.match(/当前第(\d+)页/)?.[1]);
    const total = Number(unique([...text(pane).matchAll(/共\s*(\d+)\s*项数据/g)])?.[1]);
    const table = unique(list('table',pane));
    if (!/^\d{5,30}$/.test(itemId) || !Number.isSafeInteger(page) || page<1 ||
        !Number.isSafeInteger(total) || total<page || !table) return incomplete;
    const rows = list(':scope > tbody > tr',table);
    if (!rows.length || rows.length>total || (page===1 && next.disabled!==(rows.length===total))) return incomplete;
    const coupons = new Map(), rowIds = new Set();
    for (const row of rows) {
      const key = row.getAttribute('data-row-key');
      if (key!==null) {
        if (!key.trim() || rowIds.has(key.trim())) return incomplete;
        rowIds.add(key.trim());
      }
      const cells = list(':scope > td',row);
      if (cells.length<7 || cells.some(td=>td.colSpan!==1 || td.rowSpan!==1)) return incomplete;
      const values = cells.map(text);
      const id = unique([...values[1].matchAll(/券ID\s*(\d{6,30})(?!\d)/g)])?.[1];
      const discount = unique([...values[3].matchAll(/满\s*(\d+(?:\.\d{1,2})?)\s*减\s*(\d+(?:\.\d{1,2})?)(?![\d.])/g)]);
      const stock = values[4].match(/^已领\s*总数\s*(\d+)\s+(\d+)$/);
      const dates = values[6].match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/g);
      if (!id || coupons.has(id) || !values[2].includes('商品券') || !discount || !stock ||
          !Number.isSafeInteger(Number(stock[2])) || Number(stock[1])>Number(stock[2]) ||
          !values[5] || dates?.length!==4 || dates[0]>dates[1] || dates[2]>dates[3]) return incomplete;
      coupons.set(id,{threshold:discount[1],amount:discount[2],claimed:Number(stock[1]),total:Number(stock[2]),dates});
    }
    const summary = preview('seller-coupons',[...coupons.values()],{total});
    if (!step) return summary;
    const label=next.getAttribute('aria-label').trim();
    if (!/^(?:下一页\s*[,，]?\s*当前第\d+页|当前第\d+页\s*[,，]?\s*下一页)$/.test(label) ||
        !['','下一页'].includes(text(next)) || (next.title && next.title!=='下一页') ||
        next.closest('form,a,table,[formaction],[form],[onclick]') || (next.hasAttribute('type') && next.type!=='button') ||
        (!next.disabled && next.closest('[aria-disabled=true]')))
      return step.action==='prepare' ? summary : incomplete;
    return document[Symbol.for('merchant.list.preview')]?.(step,{
      summary, keys:[...coupons.keys()], rowIds:[...rowIds], current:page, more:!next.disabled, next,
      context:JSON.stringify([identity,itemId,document.title]),
      signature:JSON.stringify([...coupons])
    }) ?? incomplete;
  }

  if (brand!=='nespresso' || !['https://work.taobao.com','https://myseller.taobao.com'].includes(origin)) return changed;
  const shops = new Set(current('header[data-shop-id],header [data-shop-id],[data-current-shop-id],body[data-shop-id]')
    .flatMap(node=>[node.dataset.currentShopId,node.dataset.shopId]).filter(value=>value!==undefined));
  if (shops.size!==1 || !shops.has(identity) || !/^[1-9]\d{0,29}$/.test(identity)) return changed;
  const ids = node => {
    const value=text(node);
    const oneId = pattern => unique([...new Set([...value.matchAll(pattern)].map(hit=>hit[1]))]);
    const productId=oneId(/商品\s*ID\s*[:：]?\s*(\d{1,30})(?!\d)/gi);
    const marketingId=oneId(/营销\s*ID\s*[:：]?\s*(\d{1,30})(?!\d)/gi);
    return productId && marketingId ? productId+':'+marketingId : null;
  };
  // The flash sale price column is distinct from both projected and required prices.
  const tables = list('table,[role=table]').map(table=>{
    const rows=list('tr,[role=row]',table);
    const headers=rows.map(row=>list('th,td,[role=columnheader],[role=cell]',row)
      .map(el=>text(el).replace(/[\s*＊]/gu,'')));
    const indices=headers.flatMap((names,index)=>names.includes('规格')&&names.includes('闪降活动价')?[index]:[]);
    return {table,rows,headers,indices};
  }).filter(t=>t.indices.length);
  if (tables.length) {
    const products = new Set(list('[aria-selected=true],.selected,.active')
      .filter(node=>node.getAttribute('aria-selected')!=='false' &&
        (node.getAttribute('aria-selected')==='true'||node.classList.contains('active')||node.classList.contains('selected')))
      .map(ids).filter(Boolean));
    if (products.size!==1 || tables.length!==1 || tables[0].indices.length!==1) return incomplete;
    const [productId,marketingId]=[...products][0].split(':');
    const [{table,rows,headers,indices:[header]}]=tables;
    const names=headers[header];
    if (names.filter(v=>v==='规格').length!==1 || names.filter(v=>v==='闪降活动价').length!==1 ||
        (table.hasAttribute('aria-rowcount') && Number(table.getAttribute('aria-rowcount'))!==rows.length)) return incomplete;
    const codes=names.map(name=>name.toUpperCase());
    if (['商品ID','营销ID','SKUID'].some(key=>codes.indexOf(key)!==codes.lastIndexOf(key))) return incomplete;
    const skuIndex=codes.indexOf('SKUID');
    const prices=new Map(), rowKeys=new Set();
    for (const row of rows.slice(header+1)) {
      const cells=list('td,[role=cell]',row);
      if (cells.length!==names.length || cells.some(c=>c.colSpan>1 || c.rowSpan>1)) return incomplete;
      const spec=text(cells[names.indexOf('规格')]);
      const priceCell=cells[names.indexOf('闪降活动价')];
      const inputs=list('input',priceCell);
      // A product switch can render the selection before the old price rows disappear.
      const labels=cells.map(text).join(' ');
      for (const [,key,id] of labels.matchAll(/(商品|营销)\s*ID\s*[:：]?\s*(\d+)/gi)) {
        if (id!==(key==='商品'?productId:marketingId)) return incomplete;
      }
      for (const [key,id] of [['商品ID',productId],['营销ID',marketingId]]) {
        const index=codes.indexOf(key);
        if (index>=0 && text(cells[index])!==id) return incomplete;
      }
      const rowKey=row.getAttribute('data-row-key');
      const sku=skuIndex<0 ? spec : text(cells[skuIndex]);
      if (!spec || !sku || prices.has(sku) || (rowKey && rowKeys.has(rowKey)) || inputs.length>1 ||
          inputs.some(el=>!['text','number'].includes(el.type))) return incomplete;
      const value=(inputs[0]?.value ?? text(priceCell)).trim().replace(/^[¥￥]\s*/,'');
      if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(value)) return incomplete;
      if (rowKey) rowKeys.add(rowKey);
      prices.set(sku,value);
    }
    if (!prices.size) return incomplete;
    const sorted=[...prices.values()].sort((a,b)=>Number(a)-Number(b));
    return preview('flash-prices',sorted,{low:sorted[0],high:sorted.at(-1)});
  }

  const statuses=['草稿','待审核','审核中','审核通过（初审通过）','排期待确认','已排期待发布（终审通过）','异常','已发布设定','活动中'];
  const entries=new Map();
  for (const row of list('tr').filter(el=>!el.closest('.next-table-lock-left,.next-table-lock-right'))) {
    const cells=list(':scope > td',row);
    if (!cells[1] || !/(?:^|[\n\t])\s*淘宝直播\s*(?:[\n\t]|$)/.test(cells[1].innerText.split('活动名称')[0])) continue;
    const key=ids(row);
    if (!key || entries.has(key) || !cells[4] || !statuses.includes(text(cells[4])) ||
        !list('a,button,span,div',row).some(node=>/^(编辑商品|查看商品|完善商品)$/.test(text(node)))) return incomplete;
    entries.set(key,text(cells[4]));
  }
  return entries.size ? preview('live-entries',[...entries.values()]) : incomplete;
}
