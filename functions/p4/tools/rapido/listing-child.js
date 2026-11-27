document.body.classList.add('embedded-review');
window.addEventListener('message',event=>{
  if(event.source!==parent||event.data?.channel!=='rapido-listing')return;
  if(event.data.action==='logs')document.getElementById('show-logs').click();
  if(event.data.action==='history')document.getElementById('show-history').click();
});
let start=null;
document.addEventListener('pointerdown',event=>{
  if(!['touch','pen'].includes(event.pointerType)||event.target.closest('input,textarea,select,button,a,summary,.table-scroll,dialog')){start=null;return;}
  start={x:event.clientX,y:event.clientY,id:event.pointerId};
});
document.addEventListener('pointercancel',()=>{start=null;});
document.addEventListener('pointerup',event=>{
  if(!start||start.id!==event.pointerId)return;
  const dx=event.clientX-start.x,dy=event.clientY-start.y;start=null;
  if(Math.abs(dx)>90&&Math.abs(dx)>Math.abs(dy)*1.8)parent.postMessage({channel:'rapido-listing',action:'swipe',direction:dx<0?'left':'right'},'*');
});
parent.postMessage({channel:'rapido-listing',action:'ready'},'*');
