// Runs only in the embedded report. No page automation or cross-origin requests.
(() => {
  'use strict';
  const project = 'ToryBurch线上精品店';
  const reports = {
    uv: {widget:35605880, day:110307944, first:128836323, columns:24},
    paid: {widget:35605737, day:110307504, first:128835776, columns:25},
  };
  const original = location.href;
  const inReport = () => location.href === original && window.parent === window.top &&
    window.parent.length === 1 && location.ancestorOrigins[0] === 'https://youshu.tencent.com' &&
    location.origin === 'https://bi.zhls.qq.com' && window.top !== window &&
    location.hash.split('?')[0] === '#/iframeview/3604/144339';

  async function read({task_id, start, end, kind}) {
    const spec = reports[kind];
    const pages = [], seen = new Set();
    let headers;
    // The service reports the page capacity in paging.total, even on the last page.
    const size = 2000;
    for (let page = 1; page <= 32; page++) {
      if (!inReport()) return {status:'LOGIN'};
      const request = {
        portal_id:3604, page_id:144339, widget_id:spec.widget,
        where_direct:[{field_id:spec.day, type:'BETWEEN', expr_rule:'DATE', value:JSON.stringify([start,end])}],
        where:[], like:[], filter:[], orderby:[spec.first,spec.first+11].map(widget_field_id=>({widget_field_id,type:-1})),
        paging:{page,size}, is_cockpit:1, is_push:0, is_cache:1, isIframe:1,
      };
      // The embed uses first-party authorization in addition to browser cookies.
      // It never leaves this frame except in the site's own HTTPS request.
      const response = await fetch('/server/api/widget/get_data', {
        method:'POST', credentials:'same-origin', mode:'same-origin', redirect:'error', cache:'no-store',
        headers:{'Content-Type':'application/json',token:new URLSearchParams(location.hash.split('?')[1]).get('token') || ''},
        signal:AbortSignal.timeout(18000), body:JSON.stringify(request),
      });
      if (!inReport()) return {status:'STORE'};
      if ([401,403].includes(response.status)) return {status:'LOGIN'};
      if (!response.ok) return {status:'UNAVAILABLE'};
      const result = await response.json();
      if ([401,403,412].includes(result.code)) return {status:'LOGIN'};
      const data = result.data;
      if (result.status_code !== 0 || data?.paging?.page !== page || data.paging.size !== size ||
          !Array.isArray(data.items) || data.items.length > size || !Array.isArray(data.fields) ||
          data.fields.length !== spec.columns || !data.fields.every((f,i)=>f.widget_field_id === spec.first+i &&
            f.widget_id === spec.widget && typeof f.widget_field_name==='string')) return {status:'SCHEMA'};
      const names = data.fields.map(f=>f.widget_field_name);
      if (headers && names.some((name,i)=>headers[i]!==name)) return {status:'SCHEMA'};
      headers = names;
      const rows = [];
      for (const raw of data.items) {
        const values = headers.map((_,i)=>{
          const key = 'w_f_c_' + (spec.first+i);
          const value = kind==='uv' && (i===1 || i===2) ? raw[key+'_dim'] ?? raw[key] : raw[key];
          if ((i===4 || kind==='paid' && i===3 || kind==='uv' && i===2) && typeof value==='string' &&
              /^(0|[1-9][0-9]{0,14})$/.test(value)) return Number(value);
          return value;
        });
        const key = JSON.stringify(values.slice(0,5));
        if (seen.has(key) || values.some(v=>v!==null && !['number','string'].includes(typeof v)) ||
            !/^\d{4}-\d{2}-\d{2}$/.test(values[0]) || values[0]<start || values[0]>end) return {status:'INCOMPLETE'};
        seen.add(key);
        rows.push(values);
      }
      if (!rows.length) {
        if (!seen.size) return {status:'EMPTY'};
        return {status:'OK',capture:{task_id,project,start,end,widget:spec.widget,headers,pages,total:seen.size,
          page_size:size,terminal_page:page}};
      }
      if (pages.length && pages.at(-1).rows.length !== size) return {status:'INCOMPLETE'};
      pages.push({page,rows});
    }
    return {status:'INCOMPLETE'};
  }

  chrome.runtime.onMessage.addListener((message,sender,reply)=>{
    if (sender.id!==chrome.runtime.id || sender.tab || message?.kind!=='tb-source' || !inReport()) return;
    const job = message.job;
    if (!job || !Object.hasOwn(reports,job.kind) || job.project!==project) return;
    read(job).then(reply,()=>reply({status:'UNAVAILABLE'}));
    return true;
  });
})();
