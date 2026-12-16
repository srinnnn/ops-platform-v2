export function selectedProduct(){
  const visible=e=>{const r=e.getBoundingClientRect();if(!r.width||!r.height||getComputedStyle(e).visibility==='hidden')return false;const x=Math.max(0,Math.min(innerWidth-1,(r.left+r.right)/2)),y=Math.max(0,Math.min(innerHeight-1,(r.top+r.bottom)/2)),top=document.elementFromPoint(x,y);return !!top&&(e.contains(top)||top.contains(e));};
  // textContent prefilter (superset of innerText, no forced layout), then the
  // original innerText checks on the few survivors only.
  const hits=[];
  for(const e of document.querySelectorAll('div,li')){
    const source=e.textContent||'';
    if(!source||source.length>6000||!/商品\s*ID/.test(source)||!/营销\s*ID/.test(source))continue;
    const text=e.innerText||'';
    if(text.length>=1800||!/商品\s*ID\s*[:：]?\s*\d+/i.test(text)||!/营销\s*ID\s*[:：]?\s*\d+/i.test(text))continue;
    if(!visible(e))continue;
    hits.push({e,text});
  }
  hits.sort((a,b)=>a.text.length-b.text.length);
  const selected=e=>{for(let p=e;p&&p!==document.body;p=p.parentElement){if(p.getAttribute('aria-selected')==='true'||/(?:^|[-_\s])(selected|active|current)(?:$|[-_\s])/.test(String(p.className)))return true;}return false;};
  hits.sort((a,b)=>Number(selected(b.e))-Number(selected(a.e)));
  for(const {text} of hits){const productId=text.match(/商品\s*ID\s*[:：]?\s*(\d+)/i)?.[1],marketingId=text.match(/营销\s*ID\s*[:：]?\s*(\d+)/i)?.[1];if(!productId||!marketingId||new Set([...text.matchAll(/商品\s*ID\s*[:：]?\s*(\d+)/gi)].map(m=>m[1])).size!==1||new Set([...text.matchAll(/营销\s*ID\s*[:：]?\s*(\d+)/gi)].map(m=>m[1])).size!==1)continue;
    const lines=text.split('\n').map(s=>s.trim()).filter(Boolean),name=lines.find(s=>!/^商品\s*ID|^营销\s*ID|^活动中$|^审核通过$/.test(s));return {productId,marketingId,name:(name||'').replace(/^[●•]/,'')};
  }return null;
}
export function readSinglePrice(){
  const visible=e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
  const clean=s=>(s||'').replace(/[\s*＊]/g,'');
  // Prefilter by textContent containment; exact innerText matching follows.
  const nodes=[...document.querySelectorAll('label,div,span,td')].filter(e=>{const t=e.textContent||'';return (t.includes('闪降活动价')||t.includes('预估闪降到手价'))&&visible(e);});
  const headers=nodes.filter(e=>clean(e.innerText)==='闪降活动价'&&![...e.children].some(c=>{const t=c.textContent||'';return t.includes('闪降活动价')&&clean(c.innerText)==='闪降活动价';}));
  if(headers.length!==1)return null;
  const h=headers[0],hr=h.getBoundingClientRect();
  const next=nodes.filter(e=>clean(e.innerText)==='预估闪降到手价').map(e=>e.getBoundingClientRect()).filter(r=>r.left>hr.right).sort((a,b)=>a.left-b.left)[0];if(!next)return null;
  const inputs=[...document.querySelectorAll('input:not([type=hidden])')].filter(visible).filter(e=>{const r=e.getBoundingClientRect(),x=(r.left+r.right)/2;return x>=hr.left-30&&x<next.left&&r.top>hr.bottom&&r.top<hr.bottom+180;});
  if(inputs.length!==1)return null;return {price:inputs[0].value,source:'页面：单规格商品闪降活动价',singleSku:true};
}

// Only identify a detail product card by both business identifiers; never use a list row.
export function markDetailProduct(target){
  document.querySelectorAll('[data-nestle-detail-product]').forEach(e=>e.removeAttribute('data-nestle-detail-product'));
  const cards=[];
  for(const e of document.querySelectorAll('div,li')){
    if(e.closest('table,.next-table'))continue;
    const source=e.textContent||'';
    if(!source||source.length>6000||!/商品\s*ID/.test(source)||!/营销\s*ID/.test(source))continue;
    if(!e.getClientRects().length||getComputedStyle(e).visibility==='hidden')continue;
    const text=e.innerText||'';
    if(text.length>1800)continue;
    const products=[...text.matchAll(/商品\s*ID\s*[:：]?\s*(\d+)/gi)].map(m=>m[1]);
    const marketing=[...text.matchAll(/营销\s*ID\s*[:：]?\s*(\d+)/gi)].map(m=>m[1]);
    if(products.length===1&&marketing.length===1&&products[0]===target.productId&&marketing[0]===target.marketingId)cards.push({e,text});
  }
  cards.sort((a,b)=>a.text.length-b.text.length);
  const card=cards[0];if(!card)return false;
  // Multiple independent matching cards are ambiguous; nested wrappers are one card.
  if(cards.some(c=>!c.e.contains(card.e)&&!card.e.contains(c.e)))return false;
  card.e.setAttribute('data-nestle-detail-product','true');return true;
}

// Failure-only diagnostic: why the target card could not be switched to.
// Counts every card that carries both identifiers, whether or not it is
// currently on screen, so a virtualised or over-long card is distinguishable
// from a detail that simply never shows the target product.
export function detailCardDiagnostic(target){
  const pairs=new Map();
  for(const e of document.querySelectorAll('div,li')){
    const source=e.textContent||'';
    if(!source||source.length>6000||!/商品\s*ID/.test(source))continue;
    const inTable=!!e.closest('table,.next-table');
    const text=e.innerText||'';
    if(text.length>2400)continue;
    const products=[...text.matchAll(/商品\s*ID\s*[:：]?\s*(\d+)/gi)].map(m=>m[1]);
    const marketing=[...text.matchAll(/营销\s*ID\s*[:：]?\s*(\d+)/gi)].map(m=>m[1]);
    if(products.length!==1||marketing.length!==1)continue;
    const key=products[0]+'/'+marketing[0],old=pairs.get(key);
    if(old&&old.len<=text.length)continue;
    pairs.set(key,{len:text.length,rects:e.getClientRects().length,shown:e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden',inTable});
  }
  if(!pairs.size)return '';
  const cards=[...pairs.entries()].slice(0,10);
  const hit=pairs.get(target.productId+'/'+target.marketingId);
  return `详情卡片 ${pairs.size} 个${hit?`（含目标 ${target.productId}/${target.marketingId}，可见=${hit.shown}，渲染=${hit.rects}，表格内=${hit.inTable}，文本${hit.len}字）`:`（无目标，现有：${cards.map(([k,v])=>k+(v.inTable?'/表格':'')+(v.shown?'':'/不可见')).join('、')||'无'}）`}`;
}
