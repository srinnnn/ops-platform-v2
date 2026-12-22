(() => {
  'use strict';
  const origin = 'https://weisas-admin.baozun.com';
  if (window !== window.top || location.origin !== origin || location.pathname !== '/newframe/') return;
  const marker = new URLSearchParams(location.search).get('opsBapeReader');
  const header = () => document.querySelector('header')?.innerText?.includes('Bape商城');
  if (!marker) {
    const online = () => chrome.runtime.sendMessage({kind:'bape-shop'}).catch(() => {});
    chrome.runtime.onMessage.addListener((m, sender, reply) => {
      if (sender.id === chrome.runtime.id && m?.kind === 'bape-present')
        reply({online:Boolean(header()), mismatch:!header() && Boolean(document.querySelector('header')?.innerText?.includes('智慧商城'))});
    });
    online();
    setInterval(online, 20000);
    return;
  }
  if (!/^[a-f0-9]{32}$/.test(marker)) return;
  let untouched = true;
  let busy = false;
  const owned = () => untouched && document.visibilityState === 'hidden' &&
    location.search === '?opsBapeReader=' + marker &&
    location.hash.split('?')[0] === '#/commodity/commoditylibrary';
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') untouched = false;
  });

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const normalize = element => element.innerText.replace(/\s/g,'');
  const visible = element => element.getClientRects().length !== 0 && !element.disabled;
  function only(selector, label) {
    const matches = [...document.querySelectorAll(selector)].filter(element =>
      visible(element) && (label === undefined || normalize(element) === label));
    if (matches.length !== 1) throw Error();
    return matches[0];
  }

  // This channel carries only the store identity and the exact-match counts needed for a preview.
  function observation(type, details = {}) {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const done = () => {
        clearTimeout(timer);
        window.removeEventListener('message', receive);
      };
      const receive = event => {
        const m = event.data;
        if (event.origin !== origin || event.source !== window || m?.type !== 'BAPE_OBSERVATION' ||
            m.marker !== marker || m.id !== id) return;
        done();
        resolve(m);
      };
      const timer = setTimeout(() => { done(); reject(Error()); }, 8000);
      window.addEventListener('message', receive);
      window.postMessage({type, marker, id, ...details}, origin);
    });
  }

  async function checkStore(store_id) {
    if (!owned()) throw Error();
    const data = await observation('BAPE_STORE');
    if (data.state === 'login') throw Error('login');
    if (data.store_id !== store_id || !header()) throw Error('mismatch');
  }

  async function query(store_id, codes) {
    for (let attempt = 0; attempt < 25 && owned(); attempt++) {
      if (header() && document.querySelector('input#code')) break;
      await sleep(200);
    }
    await checkStore(store_id);
    const items = codes.map(code => ({code}));
    const start = Date.now();
    for (const [label, status, field] of [['销售中商品','2','sale'],['仓库中商品','1','warehouse']]) {
      if (!owned()) throw Error();
      if (only('[role=tab]', label).getAttribute('aria-selected') !== 'true') {
        only('[role=tab]', label).click();
        for (let i = 0; i < 15; i++) {
          if (only('[role=tab]', label).getAttribute('aria-selected') === 'true') break;
          await sleep(200);
        }
      }
      for (const item of items) {
        if (Date.now() - start > 70000) throw Error();
        await checkStore(store_id);
        if (only('[role=tab]', label).getAttribute('aria-selected') !== 'true') throw Error();
        const input = only('input#code');
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, item.code);
        input.dispatchEvent(new Event('input', {bubbles:true}));
        await sleep(200);
        if (!owned() || input.value !== item.code || !header()) throw Error();
        const button = only('button', '查询');
        const armed = await observation('BAPE_EXPECT', {code:item.code, status});
        if (!armed.ready || !owned() || !button.isConnected || normalize(button) !== '查询' || !visible(button) ||
            input.value !== item.code || !header()) throw Error();
        button.click();
        const result = await observation('BAPE_COUNT', {request:armed.id});
        if (result.state === 'login') throw Error('login');
        if (result.store_id !== store_id || result.code !== item.code || result.status !== status ||
            !Number.isInteger(result.count) || result.count < 0 || result.count > 10) throw Error();
        item[field] = result.count;
        await chrome.runtime.sendMessage({kind:'bape-step'});
      }
    }
    await checkStore(store_id);
    return {state:'ready', store_id, items};
  }

  chrome.runtime.onMessage.addListener((m, sender, reply) => {
    if (sender.id !== chrome.runtime.id || m?.marker !== marker || !owned()) return;
    if (m.kind === 'bape-owned') { reply({owned:true}); return; }
    if (m.kind !== 'bape-query' || busy) return;
    busy = true;
    query(m.store_id, m.codes).then(reply, error => reply({
      state:['login','mismatch'].includes(error.message) ? error.message : 'failed'
    }));
    return true;
  });
})();
