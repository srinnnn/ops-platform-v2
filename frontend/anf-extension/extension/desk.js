(() => {
  'use strict';
  const origin = 'https://rscsiyu-sit.baozun.com';
  if (window !== window.top || location.origin !== origin) return;

  const pending = new Map();
  const brands = ['ANF', 'HCO'];
  const operations = ['get', 'claim', 'progress', 'finish', 'fail'];
  const post = data => window.postMessage(data, origin);
  let heartbeat;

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
    // This signal can stop a displaced registration, never approve or resume it.
    try {await chrome.runtime.sendMessage({kind:'desk-owner',employee_id});}
    catch { /* A closed tab cannot confirm another employee. */ }
  });
  window.addEventListener('portal-auth-expired', async () => {
    if (heartbeat===undefined) return;
    try { await chrome.runtime.sendMessage({kind:'desk-expired'}); }
    catch { /* A stopped background worker has no in-memory activity. */ }
    for (const finish of pending.values()) finish({ok:false,status:401});
  });
  window.addEventListener('pagehide', () => {
    clearInterval(heartbeat);
    heartbeat = undefined;
    for (const finish of pending.values()) finish({ok:false});
  });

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
    if (message.type === 'OPS_ANF_PING_V1') {
      post({type:'OPS_ANF_READY_V1', requestId, version:chrome.runtime.getManifest().version});
    } else if (message.type === 'OPS_ANF_JOB_V1') {
      const ok = await accept(message);
      if (heartbeat !== undefined) post({type:'OPS_ANF_JOB_ACK_V1', requestId, ok});
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (heartbeat === undefined || sender?.id !== chrome.runtime.id || sender.tab) return;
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
