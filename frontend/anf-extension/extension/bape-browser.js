(() => {
  'use strict';
  const deskOrigin = 'https://rscsiyu-sit.baozun.com';
  const shopOrigin = 'https://weisas-admin.baozun.com';
  const shops = new Set();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let active = false;

  chrome.tabs.onRemoved.addListener(id => shops.delete(id));
  async function shopStatus() {
    let mismatch = false;
    for (const id of shops) {
      const reply = await chrome.tabs.sendMessage(id, {kind:'bape-present'}, {frameId:0}).catch(() => null);
      if (reply?.online) return 'ready';
      if (reply?.mismatch) mismatch = true;
      if (!reply) shops.delete(id);
    }
    return mismatch ? 'mismatch' : 'login';
  }

  async function collect({store_id, codes}) {
    const state = await shopStatus();
    if (state !== 'ready') return {state};
    // Never drive the operator's own tab. Close only this untouched, inactive query tab.
    const marker = crypto.randomUUID().replaceAll('-', '');
    const url = shopOrigin + '/newframe/?opsBapeReader=' + marker + '#/commodity/commoditylibrary';
    const {id} = await chrome.tabs.create({active:false, url});
    const send = kind => chrome.tabs.sendMessage(id, {
      marker, kind, ...(kind === 'bape-query' ? {store_id, codes} : {})
    }, {frameId:0});
    try {
      for (let i = 0; i < 40; i++) {
        if ((await send('bape-owned').catch(() => null))?.owned) {
          const data = await send('bape-query');
          if (data?.state !== 'ready') return {state:data?.state === 'login' || data?.state === 'mismatch' ? data.state : 'failed'};
          if (data.store_id !== store_id || data.items?.length !== codes.length ||
              !codes.every((code,i) => data.items[i]?.code === code && ['sale','warehouse'].every(k =>
                Number.isInteger(data.items[i][k]) && data.items[i][k] >= 0 && data.items[i][k] <= 10))) return {state:'failed'};
          return {state:'ready', store_id, items:data.items.map(({code,sale,warehouse}) => ({code,sale,warehouse}))};
        }
        await sleep(250);
      }
      return {state:'login'};
    } finally {
      if ((await send('bape-owned').catch(() => null))?.owned &&
          (await chrome.tabs.get(id).catch(() => null))?.active === false) {
        await chrome.tabs.remove(id).catch(() => {});
      }
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab) return;
    if (sender.origin === shopOrigin && sender.url?.startsWith(shopOrigin + '/newframe/')) {
      if (message?.kind === 'bape-shop') shops.add(sender.tab.id);
      if (message?.kind === 'bape-shop' || message?.kind === 'bape-step') reply({ok:true});
      return;
    }
    if (sender.origin !== deskOrigin || !sender.url?.startsWith(deskOrigin + '/') ||
        message?.kind !== 'bape-collect') return;
    const {store_id, codes} = message;
    if (active || typeof store_id !== 'string' || !/^[1-9]\d{0,18}$/.test(store_id) ||
        !Array.isArray(codes) || !codes.length || codes.length > 10 ||
        codes.length !== new Set(codes).size || !codes.every(code =>
          typeof code === 'string' && /^[^\s]{1,64}$/.test(code))) {
      reply({state:'failed'});
      return;
    }
    active = true;
    collect(message).then(reply, () => reply({state:'failed'})).finally(() => { active = false; });
    return true;
  });
})();
