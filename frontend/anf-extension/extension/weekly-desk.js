(() => {
  'use strict';
  const desk = 'https://rscsiyu-sit.baozun.com';
  if (window!==window.top || location.origin!==desk) return;

  // The original task must still belong to this operator and still need this sheet.
  async function verify(job) {
    const {brand_id,employee_id,task_id,kind,start,end}=job;
    const url='/p1/'+brand_id+'/p1-tb-channel-weekly/api/weekly/'+task_id+'/collect/'+kind;
    const response=await fetch(url,{credentials:'same-origin',mode:'same-origin',cache:'no-store',
      redirect:'error',signal:AbortSignal.timeout(12000)});
    if (response.status===409) return 'RECHECK';
    if ([401,403,404].includes(response.status)) return 'DENIED';
    if (response.status!==200) return 'UNAVAILABLE';
    const current=await response.json();
    return current.task_id===task_id && current.brand_id===brand_id && current.employee_id===employee_id &&
      current.start===start && current.end===end && current.slot===kind ? 'OK':'DENIED';
  }

  async function collect(job) {
    if (!job || typeof job.brand_id!=='string' || !/^[\w-]{1,128}$/.test(job.brand_id) ||
        !/^tb-week-[a-f0-9]{32}$/.test(job.task_id) || !['uv','paid'].includes(job.kind)) return {status:'DENIED'};
    let status=await verify(job);
    if (status!=='OK') return {status};
    const result=await chrome.runtime.sendMessage({kind:'tb-weekly',job});
    if (result?.status!=='OK') return {status:result?.status || 'UNAVAILABLE'};
    status=await verify(job);
    return status==='OK'?result:{status};
  }

  window.addEventListener('message',async event=>{
    const m=event.data;
    if (event.source!==window || event.origin!==desk || m?.type!=='TB_WEEKLY_READ' ||
        !/^[a-f0-9-]{36}$/.test(m.id)) return;
    window.postMessage({type:'TB_WEEKLY_CONNECTED',id:m.id},desk);
    const result=await collect(m.job).catch(()=>({status:'UNAVAILABLE'}));
    window.postMessage({type:'TB_WEEKLY_RESULT',id:m.id,result},desk);
  });
})();
