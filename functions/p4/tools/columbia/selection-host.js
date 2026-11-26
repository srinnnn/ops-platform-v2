// Parent side: only accept sizing messages from our own module frame.
window.addEventListener('message',event=>{
  const frame=document.getElementById('selection-frame');
  if(!frame||event.source!==frame.contentWindow||event.origin!==location.origin)return;
  if(event.data?.type!=='selection:height'||!Number.isFinite(event.data.height))return;
  frame.style.height=Math.max(560,Math.min(12000,Math.ceil(event.data.height)))+'px';
});
