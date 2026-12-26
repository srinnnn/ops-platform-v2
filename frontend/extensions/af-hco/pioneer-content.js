(() => {
  'use strict';
  const isPioneer = () => window === window.top && location.origin === 'https://pioneer.baozun.com';
  if (!isPioneer()) return;

  const pending = new Map();
  const readOnly = /^https:\/\/unexapi\.baozun\.com\/(?:promotion-engine-operation\/promotion\/(?:list|P[0-9]{1,79})|pd-searcher\/products\/search-list)$/;

  async function read({url, shop, body}, signal) {
    const headers = {
      timezone: 'UTC+08:00', lang: 'zh_CN', storecode: shop, 'unex-store-code': shop,
      saastenantcode: 'ANF', accept: 'application/json, text/plain, */*'
    };
    if (body != null) headers['Content-Type'] = 'application/json';
    const response = await fetch(url, {
      method: 'POST', credentials: 'include', redirect: 'error', cache: 'no-store',
      headers, signal, body: body == null ? undefined : JSON.stringify(body)
    });
    return {status: response.status, ok: response.ok, envelope: response.ok ? await response.json() : null};
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (!isPioneer() || sender.id !== chrome.runtime.id || sender.tab ||
        message?.kind !== 'af-hco-pioneer' || typeof message.id !== 'string') return false;
    const {id, url, shop} = message;
    if (message.ping === true) {
      if (Object.keys(message).some(key => !['kind', 'id', 'ping'].includes(key))) return false;
      reply({ok: true});
      return true;
    }
    if (message.cancel === true) {
      pending.get(id)?.abort();
      return false;
    }
    if (pending.has(id) || typeof url !== 'string' || !readOnly.test(url) ||
        !['ANF0S01', 'HCO0S01'].includes(shop)) return false;
    const controller = new AbortController();
    pending.set(id, controller);
    read(message, controller.signal).then(reply, () => reply({ok: false})).finally(() => pending.delete(id));
    return true;
  });
})();
