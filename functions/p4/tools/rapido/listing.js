const el=id=>document.getElementById(id),pages=['2','4','5'],ready=new Set();
const requested=new URL(location.href).searchParams.get('task');
let active=requested==='5'?'5':['4','1','3'].includes(requested)?'4':'2';
const frames=pages.map(page=>el('listing-frame-'+page));
function show(page,focus=false){
  active=page;
  for(const id of pages){const selected=id===page,tab=el('listing-tab-'+id);tab.setAttribute('aria-selected',String(selected));tab.tabIndex=selected?0:-1;el('listing-panel-'+id).inert=!selected;if(selected&&focus)tab.focus();}
  el('listing-track').style.transform=`translateX(${-100*pages.indexOf(page)}%)`;
  const labels=['上架前商品信息复核','上架后导出复核','调价复核'],index=pages.indexOf(page);el('listing-prev').setAttribute('aria-label','上一页：'+labels[Math.max(0,index-1)]);el('listing-next').setAttribute('aria-label','下一页：'+labels[Math.min(2,index+1)]);
  el('listing-page').textContent=`${pages.indexOf(page)+1} / 3`;el('listing-prev').disabled=page==='2';el('listing-next').disabled=page==='5';
  for(const id of ['show-logs','show-history'])el(id).disabled=!ready.has(page);
  const url=new URL(location.href);url.searchParams.set('task',page);history.replaceState(null,'',url);
}
for(const page of pages){const tab=el('listing-tab-'+page);tab.onclick=()=>show(page);tab.onkeydown=e=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();show(e.key==='Home'?'2':e.key==='End'?'5':pages[Math.max(0,Math.min(2,pages.indexOf(active)+(e.key==='ArrowLeft'?-1:1)))],true);}};}
el('listing-prev').onclick=()=>move(-1);el('listing-next').onclick=()=>move(1);
function move(delta){show(pages[Math.max(0,Math.min(2,pages.indexOf(active)+delta))]);}
for(const [id,action] of [['show-logs','logs'],['show-history','history']])el(id).onclick=()=>el('listing-frame-'+active).contentWindow.postMessage({channel:'rapido-listing',action},'*');
window.addEventListener('message',event=>{
  const index=frames.findIndex(frame=>frame.contentWindow===event.source);if(index<0||event.data?.channel!=='rapido-listing')return;
  const page=pages[index];
  if(event.data.action==='ready'){ready.add(page);show(active);}
  if(event.data.action==='swipe'&&page===active)move(event.data.direction==='left'?1:-1);
});
window.addEventListener('popstate',()=>show(pages.includes(new URL(location.href).searchParams.get('task'))?new URL(location.href).searchParams.get('task'):'2'));
show(active);
