// Classic scripts share only the extension's isolated world in this document.
const biorePage = (() => {
  const namespace = 'biore-review';
  const version = chrome.runtime.getManifest().version;

  function requireValue(condition, code = 'INVALID_RESPONSE') {
    if (!condition) throw Object.assign(Error(code), {code});
  }

  function visible(selector) {
    return [...document.querySelectorAll(selector)].filter(node =>
      node.getClientRects().length && !node.closest('[hidden], [aria-hidden="true"], [role="listbox"], [role="menu"]'));
  }

  function verify({origin, shop, shopCode}) {
    requireValue(location.origin === origin, 'WRONG_SHOP');
    requireValue(!/\/(?:login|sso)(?:[./]|$)/i.test(location.pathname) &&
      !visible('input[type="password"], iframe[src*="login"], iframe[src*="passport."]').length, 'LOGIN_REQUIRED');

    const selected = visible('[data-current-shop], header [data-shop-name], [role="banner"] [data-shop-name], ' +
      'header .shop-name, [role="banner"] .shop-name, header [class*="shopName"], [role="banner"] [class*="shopName"]');
    const login = /请先登录|登录已过期|重新登录|扫码登录|^\s*登录\s*$/;
    const notices = selected.length ? visible('[role="dialog"], [role="alert"]') : [document.body];
    requireValue(!notices.some(node => login.test(node?.innerText)), 'LOGIN_REQUIRED');
    if (shopCode) {
      const coded = visible('[data-current-shop-code], header [data-shop-code], [role="banner"] [data-shop-code]');
      for (const node of coded)
        requireValue((node.dataset.currentShopCode ?? node.dataset.shopCode) === shopCode, 'WRONG_SHOP');
    }
    if (selected.length) {
      for (const node of selected) {
        const name = node.dataset.currentShop || node.dataset.shopName || node.innerText;
        requireValue(name?.trim() === shop, 'WRONG_SHOP');
        if (shopCode && node.dataset.shopCode != null)
          requireValue(node.dataset.shopCode === shopCode, 'WRONG_SHOP');
      }
    } else {
      // Never use a substring or search the body for the shop: it may occur in a result row.
      const names = visible('header, [role="banner"]').flatMap(node => node.innerText.split('\n'))
        .map(line => line.trim()).filter(line => /店(?:（新）)?$/.test(line));
      requireValue(names.length > 0 && names.every(name => name === shop), 'WRONG_SHOP');
    }
  }

  async function request(url, body) {
    // Let the browser apply the current session. Never read credentials or follow a redirect.
    const response = await fetch(url, {
      credentials: 'include', redirect: 'manual', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(20000),
      ...(body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}
        : {method: 'GET'})
    });
    requireValue(response.type !== 'opaqueredirect' && response.status !== 401 &&
      !response.headers.get('content-type')?.includes('text/html'), 'LOGIN_REQUIRED');
    requireValue(response.ok, 'READ_FAILED');
    const result = await response.json();
    requireValue(result && typeof result === 'object' && !Array.isArray(result));
    const status = [result.code, result.msg, result.msgCode, result.msgInfo].join(' ');
    requireValue(!/login|not_log|session|token|未登录|请先登录|登录失效|登录已过期/i.test(status), 'LOGIN_REQUIRED');
    return result;
  }

  function install(identity, read) {
    if (window !== window.top) return;
    chrome.runtime.onMessage.addListener((msg, sender, reply) => {
      if (sender.id !== chrome.runtime.id || sender.tab || msg?.namespace !== namespace) return false;
      const envelope = {namespace, version};
      async function run() {
        verify(identity);
        if (msg.action === 'ping') return {...envelope, ok: true, ...identity};
        const data = await read(msg);
        verify(identity);
        return {...envelope, ok: true, ...identity, data};
      }
      run().then(reply, error => {
        const code = ['LOGIN_REQUIRED', 'WRONG_SHOP', 'INVALID_RESPONSE', 'INVALID_QUERY'].includes(error?.code)
          ? error.code : 'READ_FAILED';
        reply({...envelope, ok: false, code});
      });
      return true;
    });
  }

  return {install, request, requireValue};
})();
