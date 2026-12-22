(() => {
  'use strict';
  const project = 'ToryBurch线上精品店';
  // Only the sole report opened by this store's document may return rows.
  // A switch in the same tab requires a fresh report, including a new embedded page.
  const initial = new URL(location.href);
  const stamp = crypto.randomUUID();
  function bound(url) {
    const id = url.searchParams.get('ka_id');
    const navigation = performance.getEntriesByType('navigation')[0];
    if (!navigation || new URL(navigation.name).searchParams.get('ka_id')!==id ||
        initial.searchParams.get('ka_id')!==id || window.length!==1) return false;
    const resources = performance.getEntriesByType('resource');
    const report = resources.filter(r=>r.name.split('?')[0]==='https://youshu.tencent.com/dc/api/xiaoma/getReport');
    const frame = resources.filter(r=>r.initiatorType==='iframe' &&
      r.name.startsWith('https://bi.zhls.qq.com/#/iframeview/3604/144339?'));
    return report.length===1 && frame.length===1 && report[0].responseEnd<=frame[0].startTime;
  }
  async function check() {
    const url = new URL(location.href);
    if (url.origin!=='https://youshu.tencent.com' || url.pathname!=='/dc/auto/report/page' ||
        url.searchParams.get('app_id')!=='9' || url.searchParams.get('rId')!=='916') return {status:'LOGIN'};
    const id = url.searchParams.get('ka_id');
    if (!id || !bound(url)) return {status:'REOPEN'};
    const response = await fetch('/dc/api/getUserInfo', {
      method:'POST', credentials:'same-origin', mode:'same-origin', cache:'no-store', redirect:'error',
      headers:{'Content-Type':'application/json'}, signal:AbortSignal.timeout(6000),
      body:JSON.stringify({ka_id:id,isDemo:false}),
    });
    if (!response.ok) return {status:'LOGIN'};
    const {code,data} = await response.json();
    if (code!==0 || !data || url.href!==location.href) return {status:'LOGIN'};
    const verified = data.kaNmae===project && String(data.kaId)===id &&
      data.ka_id_list?.some(k=>String(k.ka_id)===id && k.ka_name===project);
    return verified && bound(url)?{status:'OK',stamp}:{status:'STORE'};
  }
  chrome.runtime.onMessage.addListener((message,sender,reply)=>{
    if (window!==window.top || sender.id!==chrome.runtime.id || sender.tab || message?.kind!=='tb-scope') return;
    check().then(reply,()=>reply({status:'UNAVAILABLE'}));
    return true;
  });
})();
