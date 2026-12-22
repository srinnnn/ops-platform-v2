// The page can request the next step but never supplies a command, URL or report.
(() => {
  'use strict';
  const origin = 'https://rscsiyu-sit.baozun.com';
  const brand = 'b3fcfcc319ba669fae2a92780cc62601';
  const app = 'p3-bape-promotion-config';
  const endpoint = origin + '/api/p3/v1/brands/' + brand + '/' + app;
  const fixture = 'https://bape-merchant.test';
  if (window !== window.top || location.origin !== origin) return;

  const pending = new Set();
  const hex32 = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
  const match = () => {
    const params = new URLSearchParams(location.search);
    return location.pathname === '/workspace/create' &&
      [['brand_id',brand],['module','P3'],['application_id',app]].every(([key,value]) =>
        params.getAll(key).length === 1 && params.get(key) === value);
  };

  async function portal(body) {
    // Public double-submit value for this origin only. It never crosses the plugin bridge.
    const csrf = await cookieStore.get('__Host-ops-core-csrf');
    if (!csrf?.value || !match()) throw Error();
    const response = await fetch(endpoint, {
      method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      headers: {'Content-Type':'application/json', 'X-CSRF-Token':decodeURIComponent(csrf.value)},
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000)
    });
    if (response.status !== 200 || response.redirected || response.url !== endpoint) throw Error();
    return response.json();
  }

  async function observe(command) {
    const {action, environment, store_id, codes} = command;
    if (!match() || typeof store_id !== 'string' || !/^[1-9]\d{0,18}$/.test(store_id)) return {state:'failed'};
    if (environment === 'readonly' && action === 'collect') {
      return chrome.runtime.sendMessage({kind:'bape-collect', store_id, codes});
    }
    // Only the isolated test harness adds this exact permission to a disposable manifest.
    if (environment !== 'isolated' ||
        !chrome.runtime.getManifest().host_permissions.includes(fixture + '/*') ||
        !['collect','apply','verify','reconcile'].includes(action)) return {state:'failed'};
    const url = fixture + '/bridge/' + action;
    const response = await fetch(url, {
      method:'POST', credentials:'omit', redirect:'error', referrerPolicy:'no-referrer',
      cache:'no-store', headers:{'Content-Type':'application/json'},
      body:JSON.stringify(command), signal:AbortSignal.timeout(80000)
    });
    if (response.status === 401) return {state:'login'};
    if (!response.ok || response.redirected || response.url !== url) throw Error();
    return response.json();
  }

  async function run({task_id, revision, kind}) {
    let receipt;
    try {
      receipt = await portal({operation:'claim', kind, task_id, revision});
    } catch { return 'unknown'; }
    if (!receipt || typeof receipt !== 'object') return 'unknown';
    const {command, ticket} = receipt;
    if (!hex32(ticket) || !Number.isSafeInteger(receipt.revision) || receipt.revision !== revision + 1 || command?.task_id !== task_id ||
        command?.kind !== kind || (receipt.task_id !== undefined && receipt.task_id !== task_id)) return 'failed';
    let observation;
    const uncertain = ['apply','reconcile'].includes(command.action) ? 'unknown' : 'failed';
    try {
      observation = await observe(command);
      if (!observation || typeof observation !== 'object' || Array.isArray(observation)) throw Error();
    } catch { observation = {state:uncertain}; }
    try {
      await portal({operation:'report', kind, task_id, revision:receipt.revision, ticket, observation});
    } catch { return 'unknown'; }
    return ['login','mismatch','failed','unknown'].includes(observation.state) ? observation.state : 'saved';
  }

  window.addEventListener('message', async event => {
    if (event.source !== window || event.origin !== origin || !match()) return;
    const m = event.data;
    if (m?.type !== 'OPS_BAPE_COUPON_READ' || !hex32(m.id) ||
        typeof m.task_id !== 'string' || !/^[a-f0-9]{64}$/.test(m.task_id) ||
        !Number.isSafeInteger(m.revision) || m.revision < 1 ||
        !['COUPON','LADDER','SALE'].includes(m.kind) ||
        Object.keys(m).length !== 5 || pending.has(m.task_id)) return;
    pending.add(m.task_id);
    const state = await run(m).catch(() => 'unknown');
    pending.delete(m.task_id);
    if (match()) window.postMessage({type:'OPS_BAPE_COUPON_RESULT', id:m.id, report:{state}}, origin);
  });
  document.documentElement.dataset.bapeCouponReader = '1';
})();
