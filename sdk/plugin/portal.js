// Classic MV3 content script. Keep the current login in the isolated top frame.
((installPortalBridge, namespaces) => {
  'use strict';
  const origin = 'https://rscsiyu-sit.baozun.com';
  if (typeof window === 'undefined' || window !== window.top || location.origin !== origin) return;
  if (namespaces?.length) installPortalBridge({origin, namespaces});
  const url = origin + '/api/core/v1/me';
  let timer, pending;
  function cancel() {
    pending?.abort();
    pending = undefined;
  }
  async function observe() {
    if (timer === undefined || pending) return;
    const request = pending = new AbortController();
    const timeout = setTimeout(() => request.abort(), 4000);
    try {
      const response = await fetch(url, {
        method: 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
        referrerPolicy: 'no-referrer', cache: 'no-store', signal: request.signal
      });
      if (response.url !== url || response.redirected || response.status !== 200) return;
      const me = await response.json();
      if (request !== pending || request.signal.aborted || me?.status !== 'ACTIVE' ||
          typeof me.employee_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(me.employee_id)) return;
      await chrome.runtime.sendMessage({kind: 'ops-device-owner-v1', employee_id: me.employee_id});
    } catch { /* Login expiry cannot grant, resume, or revoke a device. */ }
    finally {
      clearTimeout(timeout);
      if (pending === request) pending = undefined;
    }
  }
  function start() {
    if (timer !== undefined) return;
    timer = setInterval(observe, 20000);
    void observe();
  }
  window.addEventListener('pageshow', start);
  window.addEventListener('pagehide', () => {
    clearInterval(timer);
    timer = undefined;
    cancel();
  });
  window.addEventListener('portal-auth-expired', cancel);
  window.addEventListener('portal-auth-confirmed', () => {
    cancel();
    void observe();
  });
  window.addEventListener('focus', observe);
  start();
})(/* ASSEMBLED_BRIDGE_ARGUMENTS */);
