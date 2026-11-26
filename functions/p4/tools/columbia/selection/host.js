if(new URLSearchParams(location.search).get('embedded')==='1'){
  document.documentElement.classList.add('embedded');
  let scheduled=false;
  const report=()=>{scheduled=false;const main=document.querySelector('main');if(main)parent.postMessage({type:'selection:height',height:Math.ceil(main.getBoundingClientRect().bottom+scrollY+24)},location.origin);};
  const schedule=()=>{if(!scheduled){scheduled=true;requestAnimationFrame(report);}};
  new ResizeObserver(schedule).observe(document.querySelector('main'));
  document.addEventListener('visibilitychange',schedule);window.addEventListener('resize',schedule);schedule();
}
