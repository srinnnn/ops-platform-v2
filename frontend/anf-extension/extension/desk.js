(() => {
  'use strict';
  const origin = 'https://rscsiyu-sit.baozun.com';
  if (window !== window.top || location.origin !== origin) return;

  const pending = new Map();
  const promotions = new Map();
  const brands = ['ANF', 'HCO'];
  const brandIds = {ANF:'e4df136a99874a164cf5910e8f8921c9',HCO:'ac21743329a6a4f80f7be4438c19c5ef'};
  const operations = ['get', 'claim', 'progress', 'finish', 'fail'];
  const post = data => window.postMessage(data, origin);
  let heartbeat;
  let owner, session=0;

  async function online() {
    try { await chrome.runtime.sendMessage({kind:'desk-online'}); }
    catch { /* The next heartbeat registers the page again. */ }
  }
  function start() {
    if (heartbeat !== undefined) return;
    heartbeat = setInterval(online, 20000);
    online();
    window.dispatchEvent?.(new Event('portal-auth-check'));
  }
  window.addEventListener('pageshow', start);
  window.addEventListener('portal-auth-confirmed', async event=>{
    const employee_id=event.detail?.employee_id;
    if(heartbeat===undefined || typeof employee_id!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(employee_id))return;
    if (owner!==undefined && employee_id!==owner) session++;
    owner=employee_id;
    // This signal can stop a displaced registration, never approve or resume it.
    try {await chrome.runtime.sendMessage({kind:'desk-owner',employee_id});}
    catch { /* A closed tab cannot confirm another employee. */ }
  });
  window.addEventListener('portal-auth-expired', async () => {
    if (heartbeat===undefined) return;
    session++;
    owner=null;
    try { await chrome.runtime.sendMessage({kind:'desk-expired'}); }
    catch { /* A stopped background worker has no in-memory activity. */ }
    for (const finish of pending.values()) finish({ok:false,status:401});
  });
  window.addEventListener('pagehide', () => {
    session++;
    owner=undefined;
    clearInterval(heartbeat);
    heartbeat = undefined;
    for (const finish of pending.values()) finish({ok:false});
  });

  async function read(suffix,signal) {
    const response=await fetch(origin+'/api/core/v1/me'+suffix,{
      method:'GET',credentials:'same-origin',mode:'same-origin',redirect:'error',cache:'no-store',signal
    });
    if (response.status===200) return response.json();
  }

  // Only the isolated desk talks to P4. The page supplies no operation,
  // site, activity or claim and cannot receive the collected evidence.
  async function promotion({task_id,employee_id}) {
    const id=value=>typeof value==='string' && /^[a-f0-9]{32}$/.test(value);
    if (!id(task_id) || typeof employee_id!=='string' || !/^[\w-]{1,128}$/.test(employee_id) ||
        promotions.has(task_id) || !['/workspace/workbench-p3','/workspace/workbench-p4'].includes(location.pathname)) return;
    const brands=new URLSearchParams(location.search).getAll('brand_id');
    if (brands.length!==1 || brands[0]!=='842552234f8c9496f6c55ba2359ae221') return;
    const current=session, deskUrl=location.href;
    const valid=()=>heartbeat!==undefined && current===session && location.href===deskUrl &&
      (owner===undefined || owner===employee_id);
    if (!valid()) return;
    const notify=phase=>{if(valid())post({type:'ops-rapido-promotion-receipt',task_id,phase});};
    async function write(operation,body) {
      if (!valid()) throw Error();
      const me=await read('',AbortSignal.timeout(10000));
      if (!valid() || me?.status!=='ACTIVE' || me.employee_id!==employee_id) throw Error();
      // Read only the Portal's anti-CSRF value, never a merchant cookie.
      const csrf=decodeURIComponent((await cookieStore.get('__Host-ops-core-csrf'))?.value ?? '');
      if (!valid() || !csrf) throw Error();
      const url=origin+'/api/p4/v1/rapido/promotion-reader/'+operation;
      const reply=await fetch(url,{method:'POST',mode:'same-origin',credentials:'same-origin',
        cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(60000),
        headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(body)});
      if (!valid() || reply.status!==200 || reply.redirected || reply.url!==url) throw Error();
      return reply;
    }
    promotions.set(task_id,valid);
    try {
      const claim=await (await write('claim',{task_id})).json();
      if (!valid() || claim?.task_id!==task_id || claim.employee_id!==employee_id || !id(claim.claim_id)) throw Error();
      const {claim_id,action,scope}=claim;
      notify('claimed');
      let answer;
      try {
        answer=await chrome.runtime.sendMessage({kind:'rapido-promotion',task_id,action,scope});
      } catch { /* A disconnected reader has no confirmed result. */ }
      if (!valid()) return;
      if (answer?.result) {
        // A lost response to complete is uncertain. Never follow it with fail.
        await write('complete',{task_id,claim_id,result:answer.result});
        notify('sent');
      } else {
        const reason=['LOGIN','UNAVAILABLE','MISMATCH'].includes(answer?.reason)?answer.reason:'INTERRUPTED';
        await write('fail',{task_id,claim_id,reason});
        notify('failed');
      }
    } catch {
      notify('failed');
    } finally {
      promotions.delete(task_id);
    }
  }

  async function preflight({requestId,employeeId,brand,activityId}) {
    if (!brands.includes(brand) || typeof activityId!=='string' || !/^P[0-9]{1,79}$/.test(activityId) ||
        typeof employeeId!=='string' || !/^[\w-]{1,128}$/.test(employeeId)) return;
    const current=session;
    const valid=()=>session===current && heartbeat!==undefined && (owner===undefined || owner===employeeId);
    const send=code=>post({type:'OPS_ANF_PREFLIGHT_RESULT_V2',requestId,brand,activityId,code,ok:code==='MATCH',
      ...(code==='MATCH'?{version:chrome.runtime.getManifest().version}:{}),
      ...(code==='BRAND_MISMATCH'?{actualBrand:brand==='ANF'?'HCO':'ANF'}:{})});
    if (!valid()) return send('DESK_REQUIRED');
    const signal=AbortSignal.timeout(19000);
    const app='p4-anf-hco-review';
    const brandId=brandIds[brand];
    try {
      const [me,entry]=await Promise.all([read('',signal),read('/workbench-task-entry?brand_id='+brandId+'&application_id='+app,signal)]);
      if (!valid() || signal.aborted || me?.employee_id!==employeeId || me.status!=='ACTIVE' ||
          entry?.brand_id!==brandId || entry.application_id!==app || entry.module_id!=='P4' ||
          entry.reason!=='AVAILABLE' || entry.entry!=='ANF_HCO_REVIEW') return send('DESK_REQUIRED');
    } catch { return send('DESK_REQUIRED'); }
    let response;
    try {
      response=await chrome.runtime.sendMessage({kind:'preflight',requestId,brand,activityId});
    } catch { /* A disconnected bridge cannot confirm an activity. */ }
    if (!valid()) return send('DESK_REQUIRED');
    if (signal.aborted || response?.requestId!==requestId || response.brand!==brand || response.activityId!==activityId ||
        !['MATCH','BRAND_MISMATCH','TERMINATED','UNVERIFIED','LOGIN_REQUIRED','PIONEER_REQUIRED'].includes(response.code)) {
      return send('UNVERIFIED');
    }
    send(response.code);
  }

  async function accept(message) {
    const {brand, activityId, preparation_id, preview_sha256} = message;
    if (!brands.includes(brand) || typeof activityId !== 'string' || !/^P[0-9]{1,79}$/.test(activityId) ||
        typeof preparation_id !== 'string' || !/^[\w-]{1,128}$/.test(preparation_id) ||
        typeof preview_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(preview_sha256)) return false;
    try {
      const binding = {brand, activity_id:activityId, preparation_id, preview_sha256};
      const response = await chrome.runtime.sendMessage({kind:'start', binding});
      return response?.ok === true;
    } catch {
      return false;
    }
  }

  window.addEventListener('message', async event => {
    if (heartbeat === undefined || event.source !== window || event.origin !== origin) return;
    const message = event.data;
    if (message?.type==='ops-rapido-promotion') return promotion(message);
    if (message?.type === 'OPS_ANF_RPC_RESULT_V2') {
      const finish = pending.get(message.id);
      if (!finish || typeof message.ok !== 'boolean') return;
      const result = {ok:message.ok};
      if (message.ok && message.job && typeof message.job === 'object' && !Array.isArray(message.job)) {
        result.job = message.job;
      }
      if (Number.isInteger(message.status)) result.status = message.status;
      finish(result);
      return;
    }
    const requestId = message?.requestId;
    if (typeof requestId !== 'string' || !/^[a-f0-9]{32}$/.test(requestId)) return;
    if (message.type === 'OPS_ANF_PREFLIGHT_V2') {
      await preflight(message);
    } else if (message.type === 'OPS_ANF_PING_V2') {
      post({type:'OPS_ANF_READY_V2', requestId, version:chrome.runtime.getManifest().version});
    } else if (message.type === 'OPS_ANF_JOB_V2') {
      const ok = await accept(message);
      if (heartbeat !== undefined) post({type:'OPS_ANF_JOB_ACK_V2', requestId, ok});
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (heartbeat === undefined || sender?.id !== chrome.runtime.id || sender.tab) return;
    if (message?.kind==='rapido-promotion-live') {
      respond({ok:promotions.get(message.task_id)?.()===true});
      return;
    }
    if (message?.kind === 'history') {
      post({type:'OPS_ANF_HISTORY', brand:brands.includes(message.brand) ? message.brand : null});
      respond({ok:true});
      return;
    }
    const probe = message?.kind === 'available';
    if (!probe && (message?.kind !== 'rpc' || !operations.includes(message.op) || !brands.includes(message.brand) ||
        !message.body || typeof message.body !== 'object' || Array.isArray(message.body))) return;
    const {op, brand, body} = message;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2,'0')).join('');
    function finish(reply) {
      if (!pending.delete(id)) return;
      clearTimeout(timeout);
      respond(probe ? {ok:reply.ok} : reply);
    }
    const timeout = setTimeout(() => finish({ok:false}), probe ? 1500 : 65000);
    pending.set(id, finish);
    try {
      post(probe ? {type:'OPS_ANF_PROBE_V2', id} : {type:'OPS_ANF_RPC_V2', id, op, brand, body});
    } catch {
      finish({ok:false});
    }
    return true;
  });
  start();
})();
