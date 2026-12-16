(() => {
  'use strict';
  const origin = 'https://rscsiyu-sit.baozun.com';
  if (window !== window.top || location.origin !== origin) return;
  let active;
  const post = message => window.postMessage(message, origin);
  const fail = (requestId, message) => post({type: 'OPS_ANF_RESULT_V1', requestId, ok: false, message});
  const lost = '插件连接中断。请刷新中台和先锋页面，重新打开活动详情后再读取。';
  const denied = '无法确认本次原表预览和复查权限。请确认中台登录有效，重新核对原表范围。';
  const scopes = {
    ANF: ['e4df136a99874a164cf5910e8f8921c9', 'ANF0S01'],
    HCO: ['ac21743329a6a4f80f7be4438c19c5ef', 'HCO0S01']
  };
  async function authorized({brand, preparation_id, preview_sha256, activityId}, signal, claim) {
    const [brandId, shopId] = scopes[brand];
    const url = origin + '/api/p4/v1/anf/browser-comparisons?brand_id=' + brandId +
      '&application_id=p4-anf-hco-review&shop_id=' + shopId;
    try {
      const response = await fetch(url, {
        method: 'GET', credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store', signal,
        headers: {'X-Anf-Preparation': preparation_id, 'X-Anf-Preview': preview_sha256,
          ...(activityId ? {'X-Anf-Job':'get'} : {}), ...(claim ? {'X-Anf-Claim':claim} : {})}
      });
      if (signal.aborted || response.status !== 200) return false;
      const result = await response.json();
      if (activityId) return !signal.aborted && result?.status === (claim ? 'RUNNING' : 'QUEUED') && result.brand === brand &&
        result.preparation_id === preparation_id && result.preview_sha256 === preview_sha256 && result.activity_id === activityId;
      return !signal.aborted && result?.authorized === true && result.brand === brand &&
        result.preparation_id === preparation_id && result.preview_sha256 === preview_sha256;
    } catch {
      return false;
    }
  }

  const progressUrl = origin + '/downloads#anf-job-v2';
  if (location.href === progressUrl) {
    const port = chrome.runtime.connect({name:'anf-task'});
    const control = new AbortController();
    const {signal} = control;
    let binding, claim;
    const pulse = setInterval(() => {
      if (signal.aborted || location.href !== progressUrl) return end();
      try { port.postMessage({kind:'pulse'}); } catch { end({kind:'result',ok:false,message:lost}); }
    }, 10000);
    const send = data => {
      if (location.href === progressUrl) post({type:'OPS_ANF_WORKER_REPLY', extensionId:chrome.runtime.id, data});
    };
    function end(data) {
      if (signal.aborted) return;
      control.abort();
      clearInterval(pulse);
      port.disconnect();
      if (data) send(data);
    }
    const reject = () => end({kind:'result',ok:false,message:denied});
    port.onDisconnect.addListener(() => end({kind:'result',ok:false,message:lost}));
    port.onMessage.addListener(async data => {
      if (signal.aborted) return;
      if (location.href !== progressUrl) return end();
      if (data.kind === 'binding' && !binding) binding = data;
      if (data.kind === 'result') {
        if (data.ok && (!binding || !claim || !await authorized(binding, signal, claim))) return reject();
        return end(data);
      }
      send(data);
    });
    window.addEventListener('message', async e => {
      if (e.source !== window || e.origin !== origin || e.data?.type !== 'OPS_ANF_WORKER' || !chrome.runtime?.id) return;
      if (location.href !== progressUrl) return end();
      const {kind} = e.data;
      if (kind !== 'identify' && e.data.extensionId !== chrome.runtime.id) return;
      if (signal.aborted && kind === 'identify') return send({kind:'result',ok:false,message:'请从复查工作台重新打开任务。'});
      if (signal.aborted) return;
      if (kind === 'identify') port.postMessage({kind});
      if (kind === 'start' && !claim && binding) {
        if (typeof e.data.claim_id !== 'string' || !/^[a-f0-9]{32}$/.test(e.data.claim_id)) return reject();
        claim = e.data.claim_id;
        if (!await authorized(binding, signal, claim)) return reject();
        if (location.href !== progressUrl) return end();
        if (!signal.aborted) port.postMessage({kind});
      }
      if (kind === 'stop') end();
    });
    window.addEventListener('pagehide', () => end(), {once:true});
    return;
  }

  window.addEventListener('message', async event => {
    if (event.origin !== origin || event.source !== window || !chrome.runtime?.id) return;
    const data = event.data;
    if (!data || typeof data.requestId !== 'string' || !/^[a-f0-9]{32}$/.test(data.requestId)) return;
    const {type, requestId, brand, activityId, preparation_id, preview_sha256} = data;
    if (type === 'OPS_ANF_CANCEL_V1') {
      if (active?.requestId === requestId) active.close();
      return;
    }
    if (type === 'OPS_ANF_PING_V1') {
      post({type: 'OPS_ANF_READY_V1', requestId, extensionId: chrome.runtime.id, version: chrome.runtime.getManifest().version, jobs: true});
      return;
    }
    const job = type === 'OPS_ANF_JOB_V2';
    if ((!job && type !== 'OPS_ANF_COLLECT_V2') || data.extensionId !== chrome.runtime.id) return;
    const ack = ok => post({type:'OPS_ANF_JOB_ACK_V1', requestId, extensionId:chrome.runtime.id, ok});
    if (!['ANF', 'HCO'].includes(brand) || typeof activityId !== 'string' || !/^P[0-9]{1,79}$/.test(activityId)) {
      if (job) return ack(false);
      fail(requestId, '请核对品牌和以 P 开头的活动编号。');
      return;
    }
    if (typeof preparation_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(preparation_id) ||
        typeof preview_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(preview_sha256)) {
      if (job) return ack(false);
      fail(requestId, denied);
      return;
    }
    if (job) {
      const control = new AbortController();
      const abort = () => control.abort();
      window.addEventListener('pagehide', abort);
      let ok = false;
      try {
        if (await authorized({brand, activityId, preparation_id, preview_sha256}, control.signal)) {
          ok = await chrome.runtime.sendMessage({kind:'start-job', brand, activityId, preparation_id, preview_sha256}) === true;
        }
      } catch { /* no acknowledgment */ }
      window.removeEventListener('pagehide', abort);
      if (!control.signal.aborted) ack(ok);
      return;
    }
    if (active) {
      if (active.requestId !== requestId) fail(requestId, '当前页面正在读取商品，请等本次读取结束。');
      return;
    }

    let port, pulse, deadline;
    const controller = new AbortController();
    const {signal} = controller;
    const binding = {brand, preparation_id, preview_sha256};
    const close = () => {
      if (signal.aborted) return;
      active = undefined;
      controller.abort();
      clearInterval(pulse);
      clearTimeout(deadline);
      window.removeEventListener('pagehide', close);
      port?.disconnect();
    };
    const stop = message => {
      if (signal.aborted) return;
      close();
      fail(requestId, message);
    };
    active = {requestId, close};
    window.addEventListener('pagehide', close);
    deadline = setTimeout(() => stop('读取商品超过 15 分钟。请确认先锋登录有效，打开活动详情后重新读取。'), 900000);
    try {
      if (!await authorized(binding, signal)) return stop(denied);
      if (signal.aborted) return;
      port = chrome.runtime.connect({name: 'anf-portal'});
      port.onDisconnect.addListener(() => stop(lost));
      port.onMessage.addListener(async reply => {
        if (signal.aborted) return;
        if (reply.kind === 'progress') {
          post({type: 'OPS_ANF_PROGRESS_V1', requestId, message: reply.message});
        } else if (reply.kind === 'result') {
          if (!reply.ok) return stop(reply.message);
          if (!await authorized(binding, signal)) return stop(denied);
          if (signal.aborted) return;
          close();
          post({type: 'OPS_ANF_RESULT_V1', requestId, ok: true, capture: reply.capture});
        }
      });
      port.postMessage({brand, activityId});
      // Only an active scan exchanges messages to keep the MV3 worker available.
      pulse = setInterval(() => {
        try { port.postMessage({kind: 'pulse'}); } catch { stop(lost); }
      }, 10000);
    } catch {
      stop(lost);
    }
  });
})();
