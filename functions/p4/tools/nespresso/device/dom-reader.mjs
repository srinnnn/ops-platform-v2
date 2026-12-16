// Runs in the target frame. Read input.value, never placeholders or price requirements.
export function readPriceTable(rootDocument){
  const doc=rootDocument?.nodeType===9?rootDocument:document;
  const visible=e=>!!(e.getClientRects().length&&doc.defaultView.getComputedStyle(e).visibility!=='hidden');
  const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
  const candidates=[...doc.querySelectorAll('table,[role=table],.ant-table,.next-table,.el-table')].filter(visible);
  const found=[],seenRows=new Set();
  let expectedCount=0,declaredCount=0,incomplete=false,hasTable=false;
  for(const table of candidates){
    const rows=[...table.querySelectorAll('tr,[role=row]')].filter(visible);
    let spec=-1,price=-1,headerRow=-1,width=0;
    for(let i=0;i<rows.length;i++){
      const cells=[...rows[i].querySelectorAll('th,td,[role=columnheader],[role=cell]')].filter(visible);
      const names=cells.map(c=>clean(c.innerText).replace(/[\s*＊]/g,''));
      const si=names.findIndex(t=>t==='规格'),pi=names.findIndex(t=>t==='闪降活动价');
      if(si>=0&&pi>=0){spec=si;price=pi;headerRow=i;width=cells.length;break;}
    }
    if(headerRow<0)continue;
    hasTable=true;
    const declared=table.getAttribute('aria-rowcount');
    if(declared!==null){
      // ARIA counts header rows too. Unknown/contradictory totals cannot prove coverage.
      const count=Number(declared)-headerRow-1;
      if(!Number.isSafeInteger(count)||count<1||(declaredCount&&count!==declaredCount))incomplete=true;
      declaredCount=count;
    }
    for(const row of rows.slice(headerRow+1)){
      if(seenRows.has(row))continue;
      seenRows.add(row);
      expectedCount++;
      const cells=[...row.querySelectorAll('td,[role=cell]')].filter(visible);
      if(!cells[spec]||!cells[price]||cells.length!==width){
        incomplete=true;continue;
      }
      const label=clean(cells[spec].innerText);
      if(!label||cells[price].querySelectorAll('input').length>1){incomplete=true;continue;}
      const input=cells[price].querySelector('input');
      const value=input?input.value:clean(cells[price].innerText);
      if(!value.trim()){incomplete=true;continue;}
      found.push({spec:label,price:value.replace(/^[¥￥]\s*/,''),skuId:row.getAttribute('data-row-key')||'',source:'页面：闪降活动价列'});
    }
  }
  // Custom div grids: use exact column labels and the geometry of the same visible row.
  // A unique input in that price column is required; never use adjacent estimated prices.
  if(!hasTable){
    // Skip text-less elements first (cheap), then cache texts: clean(e.innerText)
    // is requested for elements and their children repeatedly and forces layout.
    const elements=[...doc.querySelectorAll('div,span,p,label,th,td')].filter(e=>(e.textContent||'').trim()&&visible(e));
    const textCache=new Map();
    const rawText=e=>{let v=textCache.get(e);if(v===undefined){v=clean(e.innerText);textCache.set(e,v);}return v;};
    const label=e=>rawText(e).replace(/[\s*＊]/g,'');
    const leaves=elements.filter(e=>rawText(e)&&![...e.children].some(c=>visible(c)&&label(c)===label(e)));
    const specs=leaves.filter(e=>label(e)==='规格'),prices=leaves.filter(e=>label(e)==='闪降活动价');
    if(specs.length&&prices.length)hasTable=true;
    for(const sh of specs){
      const sr=sh.getBoundingClientRect();
      const aligned=prices.filter(p=>{const r=p.getBoundingClientRect();return r.left>sr.right&&Math.abs((r.top+r.bottom-sr.top-sr.bottom)/2)<45;});
      if(aligned.length!==1)continue;
      const pr=aligned[0].getBoundingClientRect();
      const otherHeaders=leaves.filter(e=>/^(可报库存|单场闪降库存|预估闪降到手价|闪降到手价最低要求)$/.test(label(e))).map(e=>e.getBoundingClientRect()).filter(r=>Math.abs((r.top+r.bottom-sr.top-sr.bottom)/2)<50);
      const nextSpec=Math.min(...otherHeaders.filter(r=>r.left>sr.right).map(r=>r.left),pr.left);
      const nextPrice=Math.min(...otherHeaders.filter(r=>r.left>pr.right).map(r=>r.left));
      if(!Number.isFinite(nextPrice))continue;
      const inputs=[...doc.querySelectorAll('input:not([type=hidden])')].filter(visible).filter(e=>{const r=e.getBoundingClientRect(),x=(r.left+r.right)/2;return x>=pr.left-30&&x<nextPrice-8&&r.top>sr.bottom;});
      const specCells=leaves.filter(e=>{const r=e.getBoundingClientRect(),text=rawText(e);return r.left>=sr.left-25&&r.left<nextSpec-10&&r.top>=sr.bottom-1&&text.length<400&&!/^(规格|\d+(\.\d+)?|[¥￥])$/.test(text)&&!e.closest('#nestle-price-capture-panel');});
      expectedCount+=specCells.length;
      if(!inputs.length||specCells.length!==inputs.length)incomplete=true;
      const seen=new Set();
      for(const cell of specCells){
        const rect=cell.getBoundingClientRect(),y=(rect.top+rect.bottom)/2;
        const matches=inputs.filter(e=>{const r=e.getBoundingClientRect();return Math.abs((r.top+r.bottom)/2-y)<=Math.max(32,rect.height/2+12);});
        if(matches.length!==1||seen.has(matches[0])||!matches[0].value.trim()){incomplete=true;continue;}
        seen.add(matches[0]);
        found.push({spec:rawText(cell),price:matches[0].value.replace(/^[¥￥]\s*/,''),skuId:'',source:'页面：自定义表格闪降活动价列（位置匹配）'});
      }
    }
  }
  const selected=[...doc.querySelectorAll('[aria-selected=true],.selected,.active,[class*=selected]')].filter(visible).map(e=>clean(e.innerText)).filter(t=>/商品\s*ID\s*[:：]/i.test(t)&&t.length<1200).sort((a,b)=>a.length-b.length)[0]||'';
  // visibleText (a full-page innerText on every call) had no callers; removed.
  if(hasTable&&(!expectedCount||expectedCount!==found.length))incomplete=true;
  return {rows:found,selected,incomplete,expectedCount:declaredCount||expectedCount};
}
