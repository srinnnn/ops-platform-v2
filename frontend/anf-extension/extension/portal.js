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
  async function authorized({brand, preparation_id, preview_sha256}, signal) {
    const [brandId, shopId] = scopes[brand];
    const url = origin + '/api/p4/v1/anf/browser-comparisons?brand_id=' + brandId +
      '&application_id=p4-anf-hco-review&shop_id=' + shopId;
    try {
      const response = await fetch(url, {
        method: 'GET', credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store', signal,
        headers: {'X-Anf-Preparation': preparation_id, 'X-Anf-Preview': preview_sha256}
      });
      if (signal.aborted || response.status !== 200) return false;
      const result = await response.json();
      return !signal.aborted && result?.authorized === true && result.brand === brand &&
        result.preparation_id === preparation_id && result.preview_sha256 === preview_sha256;
    } catch {
      return false;
    }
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
      post({type: 'OPS_ANF_READY_V1', requestId, extensionId: chrome.runtime.id, version: chrome.runtime.getManifest().version});
      return;
    }
    if (type !== 'OPS_ANF_COLLECT_V2' || data.extensionId !== chrome.runtime.id) return;
    if (!['ANF', 'HCO'].includes(brand) || typeof activityId !== 'string' || !/^P[0-9]{1,79}$/.test(activityId)) {
      fail(requestId, '请核对品牌和以 P 开头的活动编号。');
      return;
    }
    if (typeof preparation_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(preparation_id) ||
        typeof preview_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(preview_sha256)) {
      fail(requestId, denied);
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
